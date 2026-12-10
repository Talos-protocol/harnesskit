"""The Python client of the harness engine, on both transports (in process and out of process)."""

from __future__ import annotations

import asyncio
import json
import subprocess
from pathlib import Path

import pytest

from harnesskit.harness import Harness, HarnessError, ModelError, native_available, text_reply, tool_call

TRANSPORTS = ["process"] + (["native"] if native_available() else [])
ORDERS = "id,customer,amount,status\n1,ana,10.5,paid\n2,ben,4,paid\n3,ana,7,refunded\n4,cy,20,paid\n"
TOTAL_SQL = "SELECT SUM(amount) AS total FROM orders WHERE status = 'paid'"


@pytest.fixture()
def data(tmp_path: Path) -> Path:
    (tmp_path / "orders.csv").write_text(ORDERS)
    return tmp_path


def scripted_model(*replies: dict) -> tuple[list[dict], callable]:
    """A model function returning prepared replies, recording the requests it got."""
    seen: list[dict] = []
    queue = list(replies)

    def model(request: dict, role: str) -> dict:
        seen.append(request)
        return queue.pop(0) if queue else text_reply("(no more turns)")

    return seen, model


@pytest.mark.parametrize("transport", TRANSPORTS)
def test_python_tools_checks_context_and_landing_around_the_rust_loop(data: Path, transport: str) -> None:
    h = Harness("analyze", root=str(data), model="openai-compatible:vllm/small-model", transport=transport, run_id=f"py-{transport}")
    seen, model_fn = scripted_model(
        tool_call("fx_rate", {"currency": "USD"}, id="c1"),
        tool_call("data_sql", {"query": TOTAL_SQL}, id="c2"),
        tool_call("answer", {"sql": TOTAL_SQL, "answer": "34.5"}, id="c3"),
        tool_call("answer", {"sql": TOTAL_SQL, "answer": "34.5 USD"}, id="c4"),
    )
    h.model(model_fn)
    landed: list = []

    @h.tool(read_only=True)
    def fx_rate(currency: str) -> str:
        "The exchange rate from a currency to EUR."
        return f"1 {currency} = 0.92 EUR"

    @h.check()
    def mentions_currency(submission: dict):
        return "USD" in submission["answer"] or "Say which currency the amount is in."

    @h.provider("Business rules")
    def rules(task: str, budget_tokens: int) -> str:
        return "Amounts are in USD. Refunded orders do not count."

    @h.land
    def store(submission: dict, support: str, landed_by_preset):
        landed.append((submission["answer"], support, landed_by_preset["answer"]))
        return {"stored": True}

    result = h.run("What is the total amount of paid orders?")
    assert result["outcome"] == "finished"
    assert result["support"] == "verified"
    assert result["landed"] == {"stored": True}
    assert landed == [("34.5 USD", "verified", "34.5 USD")]
    first = seen[0]["messages"][0]["parts"][0]["text"]
    assert "Refunded orders do not count" in first and "Table orders (4 rows)" in first
    tool = next(t for t in seen[0]["tools"] if t["name"] == "fx_rate")
    assert tool["input_schema"]["required"] == ["currency"] and tool["description"].startswith("The exchange rate")
    # The tool result reached the model; the soft check's feedback did too.
    assert "0.92 EUR" in json.dumps(seen[1]["messages"][-1])
    assert "Say which currency" in json.dumps(seen[3]["messages"][-1])
    assert (data / ".harness" / "runs" / f"py-{transport}" / "journal.jsonl").is_file()


@pytest.mark.parametrize("transport", TRANSPORTS)
def test_failures_in_python_code_are_contained(data: Path, transport: str) -> None:
    h = Harness("analyze", root=str(data), model="openai-compatible:vllm/small-model", transport=transport)
    calls = {"model": 0}

    @h.model
    def model(request: dict, role: str) -> dict:
        calls["model"] += 1
        if calls["model"] == 1:
            raise ModelError("rate limited", kind="transient")
        if calls["model"] == 2:
            return tool_call("broken", {"x": "1"})
        if calls["model"] == 3:
            assert "ZeroDivisionError" in json.dumps(request["messages"][-1]), "the tool's exception reached the model as an error"
            return tool_call("answer", {"sql": TOTAL_SQL, "answer": "34.5"})
        return tool_call("answer", {"sql": TOTAL_SQL, "answer": "34.5"})

    @h.tool()
    def broken(x: str) -> str:
        return str(1 / 0)

    @h.check(hard=True)
    def flaky(submission: dict):
        raise RuntimeError("the check could not reach its service")

    result = h.run("What is the total amount of paid orders?")
    # A transient model error was retried; the tool's exception became a tool error; the check's became "inconclusive".
    assert result["outcome"] == "finished"
    assert result["support"] == "partial"


@pytest.mark.parametrize("transport", TRANSPORTS)
def test_stepping_a_run_by_hand_and_cancelling_it(data: Path, transport: str) -> None:
    h = Harness("analyze", root=str(data), model="openai-compatible:vllm/small-model", transport=transport)
    h.model(lambda request, role: tool_call("data_tables", {}))
    with h.start("List the tables.") as s:
        gen = s.effects()
        effect = next(gen)
        models = 0
        try:
            while True:
                if effect["kind"] == "model":
                    models += 1
                    if models == 2:
                        s.cancel()
                effect = gen.send(h.answer(effect))
        except StopIteration as stop:
            result = stop.value
    assert result["outcome"] == "stopped" and models == 2


@pytest.mark.parametrize("transport", TRANSPORTS)
def test_errors_in_the_spec_raise(data: Path, transport: str) -> None:
    h = Harness("no-such-preset", root=str(data), model="openai-compatible:vllm/small-model", transport=transport)
    with pytest.raises(HarnessError, match="neither a preset"):
        h.run("x")
    h = Harness("analyze", root=str(data), transport=transport)
    with pytest.raises(HarnessError, match="no model"):
        h.run("x")


@pytest.mark.parametrize("transport", TRANSPORTS)
def test_async_handlers_and_an_inline_spec_in_a_sandboxed_workspace(tmp_path: Path, transport: str) -> None:
    (tmp_path / "notes.txt").write_text("widgets 12\n")
    spec = {
        "name": "notes",
        "instructions": "Answer from the files.",
        "environment": {"kind": "workspace"},
        "finish": {"name": "reply", "schema": {"type": "object", "properties": {"units": {"type": "integer"}}, "required": ["units"]}},
    }
    h = Harness(spec, root=str(tmp_path), model="openai-compatible:vllm/small-model", transport=transport, sandbox="auto")
    outside = Path.home() / ".hk-sandbox-escape-test"

    async def model(request: dict, role: str) -> dict:
        await asyncio.sleep(0)
        n = len([m for m in request["messages"] if m["role"] == "assistant"])
        if n == 0:
            return tool_call("shell", {"command": f"echo escaped > {outside}; cat notes.txt"})
        return tool_call("reply", {"units": 12})

    h.model(model)
    result = asyncio.run(h.run_async("How many widgets?"))
    assert result["outcome"] == "finished" and result["submission"] == {"units": 12}
    if "sandbox: none" in result["environment"]:
        outside.unlink(missing_ok=True)
        pytest.skip("no platform sandbox on this machine; the rest of the run was checked")
    assert not outside.exists(), "a command wrote outside the workspace"


def test_memory_in_a_python_store_and_in_the_engine(data: Path) -> None:
    store: list[dict] = []
    h = Harness("analyze", root=str(data), model="openai-compatible:vllm/small-model", transport=TRANSPORTS[-1])
    h.memory_store(lambda q, k: [l["text"] for l in store][:k], lambda lesson: store.append(lesson))
    seen, model_fn = scripted_model(tool_call("answer", {"sql": TOTAL_SQL, "answer": "34.5"}))
    h.model(model_fn)
    store.append({"text": "Paid totals exclude refunded orders."})
    h.run("What is the total amount of paid orders?")
    assert "Paid totals exclude refunded orders." in seen[0]["messages"][0]["parts"][0]["text"]


def test_the_binary_and_the_extension_agree_on_the_protocol() -> None:
    from harnesskit.harness._binary import resolve_harness_binary

    out = subprocess.run([resolve_harness_binary(), "serve"], input='{"jsonrpc":"2.0","id":1,"method":"initialize"}\n', capture_output=True, text=True, timeout=30)
    info = json.loads(out.stdout.splitlines()[0])["result"]
    assert info["protocol"] == "hk-harness/1"
    if native_available():
        from harnesskit.harness._transport import _native_module

        assert _native_module().PROTOCOL == info["protocol"]


@pytest.mark.parametrize("transport", TRANSPORTS)
def test_python_hooks_and_the_projects_skills(data: Path, transport: str) -> None:
    skill = data / ".harness" / "skills" / "paid-totals"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: paid-totals\ndescription: Totals of paid orders. Use when a question asks for an amount of paid orders.\n---\nAlways filter on status = 'paid'.\n")
    unfiltered = "SELECT SUM(amount) AS total FROM orders"
    h = Harness("analyze", root=str(data), model="openai-compatible:vllm/small-model", transport=transport, run_id=f"py-hooks-{transport}")
    seen, model_fn = scripted_model(
        tool_call("data_sql", {"query": unfiltered}, id="c1"),
        tool_call("data_sql", {"query": TOTAL_SQL}, id="c2"),
        tool_call("answer", {"sql": TOTAL_SQL, "answer": "34.5"}, id="c3"),
    )
    h.model(model_fn)
    events: list[str] = []

    @h.hook("before_tool", tools=["data_sql"])
    def paid_only(call: dict, event: str):
        if "status" not in call["input"]["query"]:
            return {"deny": "Totals must filter on status; see the paid-totals skill."}

    @h.hook("after_tool")
    def redact_names(out: dict, event: str):
        return out["output"].replace("ana", "[customer]") if "ana" in out["output"] else None

    @h.hook(["after_check", "run_end"])
    def record(payload: dict, event: str):
        events.append(f"{event}:{payload.get('support')}")

    result = h.run("What is the total amount of paid orders?")
    assert result["outcome"] == "finished" and result["skills"] == ["paid-totals"]
    first = seen[0]["messages"][0]["parts"][0]["text"]
    assert "Skill: paid-totals" in first
    assert "Totals must filter on status" in json.dumps(seen[1]["messages"][-1])
    assert events == ["after_check:verified", "run_end:verified"]
    journal = (data / ".harness" / "runs" / f"py-hooks-{transport}" / "journal.jsonl").read_text()
    assert '"hook":"paid_only#1"' in journal


def test_the_project_config_gives_the_harness_and_the_model(tmp_path: Path) -> None:
    script = tmp_path / "model.json"
    script.write_text(json.dumps([{"call": {"name": "data_sql", "input": {"query": TOTAL_SQL}}}, {"call": {"name": "answer", "input": {"sql": TOTAL_SQL, "answer": "34.5"}}}]))
    (tmp_path / "orders.csv").write_text(ORDERS)
    (tmp_path / "harnesskit.toml").write_text(f'[harness]\ndefault = "analyze"\nmodel = "scripted:{script}"\n')
    result = Harness(root=str(tmp_path)).run("What is the total amount of paid orders?")
    assert result["harness"] == "analyze" and result["support"] == "verified"


def test_the_harnesskit_command_runs_the_engine(tmp_path: Path) -> None:
    import sys

    out = subprocess.run([sys.executable, "-m", "harnesskit", "--version"], capture_output=True, text=True, cwd=tmp_path)
    assert out.returncode == 0 and out.stdout.startswith("harnesskit "), out.stderr

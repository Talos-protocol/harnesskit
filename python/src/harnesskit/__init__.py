"""HarnessKit: one harness engine (Rust) for every agent, script and model in a project.

From Python::

    from harnesskit import Harness

    h = Harness("analyze", root="data/", model="anthropic:claude-haiku-5-5", skills=["skills/"])

    @h.hook("before_tool", tools=["shell"])
    def no_deploys(call, event):
        if "kubectl" in call["input"]["command"]:
            return {"deny": "Deploys go through CI."}

    result = h.run("What is the total amount of paid orders?")

From the command line: ``harnesskit init --agent claude-code``, ``harnesskit run``, ``harnesskit doctor``.
"""

from .harness import Harness, HarnessError, ModelError, Session, native_available, text_reply, tool_call

__all__ = ["Harness", "Session", "HarnessError", "ModelError", "tool_call", "text_reply", "native_available"]

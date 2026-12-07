#!/usr/bin/env bash
# Install the OFFICIAL BrowseComp-Plus tooling (texttron/BrowseComp-Plus, MIT) for the
# HarnessKit adapter: a SLIM uv venv with only what BM25 retrieval, query decryption
# and the official OpenAI-judge evaluator need (pyserini, datasets, openai). The
# upstream pyproject also pulls vllm/deepspeed/torch for local Qwen judges and
# embedding retrievers; we do not install those.
#
#   BCP_HOME   where to clone it (default ~/bench/BrowseComp-Plus)
#   BCP_REF    pinned commit (bump deliberately and note it in CHANGELOG.md)
# Needs Java 21 on PATH (pyserini / Lucene).
set -euo pipefail
BCP_HOME="${BCP_HOME:-$HOME/bench/BrowseComp-Plus}"
BCP_REF="${BCP_REF:-0469490}"
UV="${UV:-$(command -v uv || echo "$HOME/.local/bin/uv")}"

if [ ! -d "$BCP_HOME/.git" ]; then
  mkdir -p "$(dirname "$BCP_HOME")"
  git clone -q https://github.com/texttron/BrowseComp-Plus.git "$BCP_HOME"
fi
cd "$BCP_HOME"
git fetch -q origin || true
git checkout -q "$BCP_REF"
java -version 2>&1 | head -1
[ -d .venv-hk ] || "$UV" venv -q --python 3.12 .venv-hk
VIRTUAL_ENV="$BCP_HOME/.venv-hk" "$UV" pip install -q "pyserini==1.2.0" "datasets>=4.0.0" "openai>=1.97.0" "huggingface_hub[cli]" "pytrec-eval-terrier" "python-dotenv" "tqdm" "rich" "faiss-cpu" "torch" "transformers" --index-strategy unsafe-best-match --extra-index-url https://download.pytorch.org/whl/cpu
PY="$BCP_HOME/.venv-hk/bin/python"

# Official prebuilt BM25 (Lucene) index over Tevatron/browsecomp-plus-corpus.
if [ ! -d indexes/bm25 ]; then
  "$BCP_HOME/.venv-hk/bin/hf" download Tevatron/browsecomp-plus-indexes --repo-type=dataset --include="bm25/*" --local-dir ./indexes
fi
# Decrypt the queries with the official script (output stays in the gitignored checkout).
mkdir -p data topics-qrels
if [ ! -f data/browsecomp_plus_decrypted.jsonl ]; then
  "$PY" scripts_build_index/decrypt_dataset.py --output data/browsecomp_plus_decrypted.jsonl --generate-tsv topics-qrels/queries.tsv
fi
echo "BrowseComp-Plus $(git rev-parse --short HEAD) ready in $BCP_HOME (venv .venv-hk)"

#!/bin/sh
# Fast (<20ms) SessionStart hook for AntiAtom.
# Detects .agents/code-map/ and docs/README.md in the active JS/TS workspace.
# Uses jq when available, with a full python3 fallback.

PAYLOAD="$(cat 2>/dev/null || true)"
if [ -z "$PAYLOAD" ]; then
  printf '{}\n'
  exit 0
fi

extract_ws() {
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$PAYLOAD" | jq -r '(.workspacePaths[0] // .cwd // "")' 2>/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    printf '%s' "$PAYLOAD" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    ws = (d.get("workspacePaths") or [""])[0] or d.get("cwd") or ""
    print(ws)
except Exception:
    pass
' 2>/dev/null || true
  fi
}

emit_msg() {
  MSG="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -cn --arg m "$MSG" '{injectSteps:[{systemMessage:{systemMessage:$m}}]}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
print(json.dumps({"injectSteps": [{"systemMessage": {"systemMessage": sys.argv[1]}}]}, ensure_ascii=False))
' "$MSG"
  else
    printf '{}\n'
  fi
}

WS="$(extract_ws)"
if [ -z "$WS" ] || [ ! -d "$WS" ]; then
  printf '{}\n'
  exit 0
fi

HAS_MAP=0
if [ -f "$WS/.agents/code-map/SUMMARY.md" ]; then
  HAS_MAP=1
fi

HAS_DOCS=0
if [ -f "$WS/docs/README.md" ]; then
  HAS_DOCS=1
fi

IS_JS_TS=0
if [ -f "$WS/package.json" ] || [ -f "$WS/tsconfig.json" ]; then
  IS_JS_TS=1
fi

if [ "$HAS_MAP" -eq 1 ]; then
  if [ "$HAS_DOCS" -eq 1 ]; then
    emit_msg "[antiatom] Code map ready at .agents/code-map/ (SUMMARY.md, COMPONENTS.md, graph.json) and docs index at docs/README.md. Check them before creating components/utilities or editing shared modules."
  else
    emit_msg "[antiatom] Code map ready at .agents/code-map/ (SUMMARY.md, COMPONENTS.md, graph.json). Check it before creating components/utilities or editing shared modules."
  fi
  exit 0
fi

if [ "$IS_JS_TS" -eq 1 ]; then
  if [ "$HAS_DOCS" -eq 1 ]; then
    emit_msg "[antiatom] TS/JS workspace with docs/README.md detected, but .agents/code-map/ is not initialized yet. Use the code-map skill before cross-file edits or component additions, or repo-audit for a full repo diagnosis."
  else
    emit_msg "[antiatom] TS/JS workspace detected without .agents/code-map/. Use the code-map skill before cross-file edits or component additions, or repo-audit for a full repo diagnosis."
  fi
  exit 0
fi

printf '{}\n'

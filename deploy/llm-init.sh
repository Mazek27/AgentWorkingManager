#!/bin/sh
# Entrypoint of the llm service: pull the embedding model in the background, serve in the foreground (PID 1).
# AWM_EMBED_MODEL: model to pull (default bge-m3); empty or "none" skips the pull. Idempotent: a model already on the volume is not downloaded again.

MODEL="${AWM_EMBED_MODEL-bge-m3}"
[ -z "$MODEL" ] && MODEL=none

log() { echo "[llm-init] $*"; }

pull_model() {
  i=0
  while ! ollama list >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -ge 120 ]; then
      log "ollama server not ready after 120 s, giving up on pulling $MODEL"
      return 0
    fi
    sleep 1
  done
  if ollama show "$MODEL" >/dev/null 2>&1; then
    log "model present: $MODEL"
    return 0
  fi
  attempt=1
  delay=5
  while [ "$attempt" -le 5 ]; do
    log "pulling $MODEL (attempt $attempt)"
    if ollama pull "$MODEL"; then
      log "model ready: $MODEL"
      return 0
    fi
    log "pull of $MODEL failed, retrying in ${delay} s"
    sleep "$delay"
    delay=$((delay * 2))
    attempt=$((attempt + 1))
  done
  log "giving up on pulling $MODEL; the server keeps running"
}

if [ "$MODEL" = none ]; then
  log "AWM_EMBED_MODEL is empty or none, skipping the model pull"
else
  pull_model &
fi

exec /bin/ollama serve "$@"

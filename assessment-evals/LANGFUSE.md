# Langfuse tracing for assessment model calls

LiteLLM runs as an **in-process Router** inside `assessment-inference` and
`assessment-external-grading` (no proxy container on the VPS). Its config is
`assessment-config/litellm.yaml` (template: `assessment-config/litellm.example.yaml`)
and its env file is `.env.assessment-litellm`, which compose loads into both
services as a second `env_file`.

## Enable (cloud / external Langfuse only)

Do **not** self-host Langfuse on this VPS: it needs Postgres + ClickHouse +
Redis + web workers and the host has ~1.9 GiB RAM total (~600 MiB free).

1. Create a Langfuse project on Langfuse Cloud (or an existing external
   Langfuse host reachable over HTTPS).
2. Add the keys to `/opt/stockvn/.env.assessment-litellm` (chmod 600):

   ```dotenv
   LANGFUSE_PUBLIC_KEY=pk-lf-...
   LANGFUSE_SECRET_KEY=sk-lf-...
   LANGFUSE_HOST=https://cloud.langfuse.com   # EU; use https://us.cloud.langfuse.com for US
   ```

3. In `/opt/stockvn/assessment-config/litellm.yaml`, under `litellm_settings:`
   uncomment / add the callback (already present commented in the template):

   ```yaml
   litellm_settings:
     drop_params: true
     num_retries: 1
     request_timeout: 85
     success_callback: ["langfuse"]
   ```

4. Restart the services so the new env vars are picked up (the config file is
   re-read per call, but `LANGFUSE_*` are read from the process environment at
   import time):

   ```bash
   cd /opt/stockvn
   docker compose -f docker-compose.prod.yml --env-file .env.prod \
     --profile assessment up -d assessment-inference assessment-worker
   # only when external text grading is enabled (profile assessment-external):
   docker compose -f docker-compose.prod.yml --env-file .env.prod \
     --profile assessment-external up -d assessment-external-grading
   ```

5. Verify: make one model call (e.g. a grading job or the promptfoo suite in
   `assessment-evals/`), then open Langfuse → Traces. You should see the model
   alias (`assessment-vision` / `assessment-text`), tokens, latency and cost.

## Privacy before enabling with real student data

LiteLLM's Langfuse callback logs request messages and responses by default —
for this pipeline that includes **page images (base64 data URLs)** and
**student answers**. Before enabling tracing in production:

- Keep tracing off until the school accepts the Langfuse host/data region, or
  use a Langfuse project with masking + short retention.
- Prefer metadata-only traces: LiteLLM supports
  `litellm_settings.turn_off_message_logging: true` (messages omitted, tokens
  and cost kept). The sidecar currently propagates only `drop_params`,
  `num_retries`, `request_timeout` and `success_callback` from
  `litellm_settings`; to use this flag the gateway owner needs to add
  `module.turn_off_message_logging = bool(settings.get("turn_off_message_logging", False))`
  in `litellm_router()` in `assessment-inference/app.py` (and the same in the
  external-grading entry point if it has its own router setup), then add
  `turn_off_message_logging: true` under `litellm_settings`.
- The inference container already has outbound HTTPS via
  `assessment-inference-egress`; if the Langfuse host is not reachable through
  that network policy, tracing calls will fail silently — check container logs.

## Metadata worth attaching (future)

LiteLLM callbacks accept a `metadata` dict per call. The sidecar's
`/v1/generate*` payloads do not carry tenant IDs today (by privacy design),
so useful dimensions to add later are `role` (`privacy_layout`,
`image_reader`, `key_builder`, `external_text_grading`), `model_alias`,
`assessment_id`/`submission_id` (only if allowed by the data policy), and
`input_revision`. Per-call usage/cost/latency already lives in
`school_assessment_provider_calls`; Langfuse is for prompt-level traces and
drift debugging, not billing.

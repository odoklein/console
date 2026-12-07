-- New commits on the CRM's branch (main) and their server-side image builds. The scheduler records
-- each new head as an "available" build; an operator clicks "Reconstruire et déployer", the build
-- runner builds the migrate and runtime images with the capped buildx builder, checks them, then
-- starts an ordinary fleet rollout (src/rollouts.ts). See src/builds.ts.

CREATE TABLE builds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sha           text NOT NULL UNIQUE,
  -- image tag: the first 8 characters of the sha (the server registry's convention)
  tag           text NOT NULL,
  branch        text NOT NULL,
  message       text NOT NULL DEFAULT '',
  author        text NOT NULL DEFAULT '',
  committed_at  timestamptz,
  url           text,
  -- commits since the version the agencies run: [{ sha, message, author, date, url }]
  changes       jsonb NOT NULL DEFAULT '[]',
  changes_base  text,
  status        text NOT NULL DEFAULT 'available'
                CHECK (status IN ('available', 'superseded', 'dismissed', 'queued', 'running', 'succeeded', 'failed')),
  -- [{ id, label, result, note?, at? }], same shape as jobs.steps
  steps         jsonb NOT NULL DEFAULT '[]',
  -- agencies to upgrade once the images are built, in order; empty = build only
  agency_ids    uuid[] NOT NULL DEFAULT '{}',
  rollout_id    uuid REFERENCES rollouts(id),
  error         text,
  attempts      int NOT NULL DEFAULT 0,
  created_by    uuid REFERENCES operators(id),
  detected_at   timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz
);
-- One build at a time: the capped builder has 3 CPUs and 6 GB, a second build would only queue in it.
CREATE UNIQUE INDEX builds_one_active ON builds ((true)) WHERE status IN ('queued', 'running');
CREATE INDEX builds_detected ON builds (detected_at DESC);

CREATE TABLE build_logs (
  id        bigserial PRIMARY KEY,
  build_id  uuid NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
  at        timestamptz NOT NULL DEFAULT now(),
  line      text NOT NULL
);
CREATE INDEX build_logs_build ON build_logs (build_id, id);

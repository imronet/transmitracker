-- 0007_commute_alert_timing.sql
-- Adds per-commute alert timing controls to public.commutes:
-- - alert_lead_min: minutes before recommended departure (0..180, default 30 matching evaluator t30 lead).
-- - alert_fixed_sec: optional fixed Bogota local clock time in seconds since midnight (0..86399).

ALTER TABLE public.commutes
  ADD COLUMN IF NOT EXISTS alert_lead_min integer NOT NULL DEFAULT 30
    CHECK (alert_lead_min BETWEEN 0 AND 180);

ALTER TABLE public.commutes
  ADD COLUMN IF NOT EXISTS alert_fixed_sec integer NULL
    CHECK (alert_fixed_sec BETWEEN 0 AND 86399);

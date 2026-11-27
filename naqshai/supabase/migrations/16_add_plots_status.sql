-- ===================================================
-- NAQSHAI: Add Lifecycle Status to Plots Table
-- Migration Script: 16_add_plots_status.sql
-- ===================================================

-- Adds lifecycle status column to public.plots to support soft-deletion (archiving)
ALTER TABLE public.plots 
ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'published';

-- Add index on status for high-performance inventory filtering
CREATE INDEX IF NOT EXISTS idx_plots_status ON public.plots(status);

COMMENT ON COLUMN public.plots.status IS 'Lifecycle status of plot: published, archived, or unlisted.';

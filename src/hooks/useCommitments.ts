import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";

export interface Commitment {
  id: string;
  title: string;
  description: string | null;
  scheduled_at: string;
  duration_minutes: number | null;
  location: string | null;
  google_event_id: string | null;
}

type Range = "week" | "all";

export function useCommitments(initialRange: Range = "week") {
  const { t } = useTranslation();
  const [commitments, setCommitments] = useState<Commitment[]>([]);
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState<Range>(initialRange);

  const fetch = useCallback(async (overrideRange?: Range) => {
    const activeRange = overrideRange ?? range;
    setLoading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) { setLoading(false); return; }

      const now = Date.now();
      const since = new Date(now - 24 * 60 * 60 * 1000).toISOString();

      let query = supabase
        .from("commitments")
        .select("id, title, description, scheduled_at, duration_minutes, location, google_event_id")
        .eq("user_id", user.id)
        .gte("scheduled_at", since)
        .order("scheduled_at", { ascending: true });

      if (activeRange === "week") {
        const until = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
        query = query.lte("scheduled_at", until).limit(50);
      } else {
        query = query.limit(200);
      }

      const { data, error } = await query;

      if (error) throw error;
      setCommitments((data ?? []) as Commitment[]);
    } catch (e) {
      console.error("Error fetching commitments:", e);
      toast({
        title: t('commitments.toasts.loadError'),
        description: t('commitments.toasts.loadErrorDesc'),
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => { fetch(); }, [fetch]);

  const setRangeAndFetch = (next: Range) => {
    setRange(next);
    fetch(next);
  };

  return { commitments, loading, refresh: fetch, range, setRange: setRangeAndFetch };
}

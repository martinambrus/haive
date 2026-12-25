'use client';

import { useEffect, useState } from 'react';
import { api } from './api-client';

const POLL_MS = 2000;

/** The progress line of the task's runtime ensure job, polled while `active`. */
export function useRuntimeProgress(taskId: string, active: boolean): string | null {
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let live = true;
    // One read at a time, so a slow answer cannot replace a newer one.
    let reading = false;
    const timer = setInterval(() => {
      if (reading) return;
      reading = true;
      void api
        .get<{ message: string | null }>(`/tasks/${taskId}/runtime-progress`)
        .then((data) => {
          if (live) setMessage(data.message);
        })
        .catch(() => undefined)
        .finally(() => {
          reading = false;
        });
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
      setMessage(null);
    };
  }, [taskId, active]);

  return active ? message : null;
}

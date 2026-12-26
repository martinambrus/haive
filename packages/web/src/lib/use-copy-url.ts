'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export function useCopyUrl() {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const copy = useCallback((url: string) => {
    void navigator.clipboard?.writeText(url).then(
      () => {
        if (!mounted.current) return;
        clearTimeout(timer.current);
        setCopied(url);
        timer.current = setTimeout(() => setCopied(null), 1500);
      },
      () => {},
    );
  }, []);

  return { copied, copy };
}

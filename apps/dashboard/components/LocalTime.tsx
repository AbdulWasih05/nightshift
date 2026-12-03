'use client';

import { useEffect, useState } from 'react';

const FORMATS = {
  // "Fri, 23 Oct, 2:00 am" in the viewer's own timezone and locale.
  datetime: { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' },
  date: { weekday: 'short', day: 'numeric', month: 'short' },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

/**
 * A date in the reader's timezone. The server (UTC on Render) cannot know it, so the first paint shows UTC,
 * labelled as such, and the browser replaces it after mount.
 */
export function LocalTime({ iso, format = 'datetime' }: { iso: string; format?: keyof typeof FORMATS }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => setText(new Intl.DateTimeFormat(undefined, FORMATS[format]).format(new Date(iso))), [iso, format]);
  const fallback = `${new Intl.DateTimeFormat('en-GB', { ...FORMATS[format], timeZone: 'UTC' }).format(new Date(iso))} UTC`;
  return (
    <time dateTime={iso} title={new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'}>
      {text ?? fallback}
    </time>
  );
}

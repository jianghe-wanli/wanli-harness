const PATHS = {
  sidebar:
    '<rect x="3" y="3.5" width="18" height="17" rx="3.5"/><path d="M3 7a3.5 3.5 0 0 1 3.5-3.5H9.5v17H6.5A3.5 3.5 0 0 1 3 17Z" fill="currentColor" fill-opacity="0.14" stroke="none"/><path d="M9.5 3.5v17"/>',
  panel:
    '<rect x="3" y="3.5" width="18" height="17" rx="3.5"/><path d="M14.5 3.5h3A3.5 3.5 0 0 1 21 7v10a3.5 3.5 0 0 1-3.5 3.5h-3Z" fill="currentColor" fill-opacity="0.14" stroke="none"/><path d="M14.5 3.5v17"/>',
  split:
    '<rect x="3" y="3.5" width="18" height="17" rx="3.5"/><path d="M12 3.5h5.5A3.5 3.5 0 0 1 21 7v10a3.5 3.5 0 0 1-3.5 3.5H12Z" fill="currentColor" fill-opacity="0.12" stroke="none"/><path d="M12 3.5v17"/>',
  folder:
    '<path d="M20 19.5a2.5 2.5 0 0 0 2-2.45V9a2.5 2.5 0 0 0-2.5-2.5h-6.8a2 2 0 0 1-1.6-.8L9.9 4.3a2 2 0 0 0-1.6-.8H4.5A2.5 2.5 0 0 0 2 6v11a2.5 2.5 0 0 0 2.5 2.5Z" fill="currentColor" fill-opacity="0.13"/>',
  dots: '<circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  diff: '<path d="M14.5 2.5h-8A2.5 2.5 0 0 0 4 5v14a2.5 2.5 0 0 0 2.5 2.5h11A2.5 2.5 0 0 0 20 19V8Z" fill="currentColor" fill-opacity="0.12"/><path d="M9.5 10.5h5"/><path d="M12 8v5"/><path d="M9.5 16.5h5"/>',
  terminal:
    '<rect x="3" y="4" width="18" height="16" rx="3.5" fill="currentColor" fill-opacity="0.11"/><path d="m7.5 10 2.5 2.2-2.5 2.3"/><path d="M12.5 14.5h4"/>',
  compose:
    '<path d="M11.5 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-5"/><path d="M18.3 3.3a2.2 2.2 0 0 1 3.1 3.1l-8.9 8.9-3.6.9.9-3.6Z" fill="currentColor" fill-opacity="0.16"/>',
  search:
    '<circle cx="11" cy="11" r="6.8" fill="currentColor" fill-opacity="0.1"/><path d="m20.5 20.5-4.3-4.3"/>',
  plug: '<path d="M12 21.5v-4.5"/><path d="M9 8V3"/><path d="M15 8V3"/><path d="M18 8.5v4a4.5 4.5 0 0 1-4.5 4.5h-3A4.5 4.5 0 0 1 6 12.5v-4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1Z" fill="currentColor" fill-opacity="0.13"/>',
  sliders:
    '<path d="M20 7.5h-8.5"/><path d="M13.5 16.5H4"/><circle cx="7.5" cy="7.5" r="2.7" fill="currentColor" fill-opacity="0.18"/><circle cx="16.5" cy="16.5" r="2.7" fill="currentColor" fill-opacity="0.18"/>',
  copy: '<rect x="8.5" y="8.5" width="12.5" height="12.5" rx="3" fill="currentColor" fill-opacity="0.12"/><path d="M5.5 15.5H5A2.5 2.5 0 0 1 2.5 13V5A2.5 2.5 0 0 1 5 2.5h8A2.5 2.5 0 0 1 15.5 5v.5"/>',
  undo: '<path d="M4 7.5v5.5h5.5"/><path d="M20 17.5a8.5 8.5 0 0 0-8.5-8.5c-2.6 0-5 1.2-6.6 3.1L4 13"/>',
  plus: '<path d="M5.5 12h13"/><path d="M12 5.5v13"/>',
  shield:
    '<path d="M19.5 12.8c0 4.8-3.3 7.3-7.1 8.6a1.2 1.2 0 0 1-.8 0C7.8 20.1 4.5 17.6 4.5 12.8V6.5a1.2 1.2 0 0 1 1-1.2c2.1-.3 4.3-1.2 5.9-2.5a1 1 0 0 1 1.2 0c1.6 1.3 3.8 2.2 5.9 2.5a1.2 1.2 0 0 1 1 1.2Z" fill="currentColor" fill-opacity="0.14"/>',
  box: '<path d="M20.5 8.2a2.2 2.2 0 0 0-1.1-1.9l-6.3-3.6a2.2 2.2 0 0 0-2.2 0L4.6 6.3a2.2 2.2 0 0 0-1.1 1.9v7.6a2.2 2.2 0 0 0 1.1 1.9l6.3 3.6a2.2 2.2 0 0 0 2.2 0l6.3-3.6a2.2 2.2 0 0 0 1.1-1.9Z" fill="currentColor" fill-opacity="0.12"/><path d="m3.9 7.3 8.1 4.7 8.1-4.7"/><path d="M12 21.5V12"/>',
  branch:
    '<path d="M6.5 3.5v11.5"/><circle cx="17.5" cy="6.5" r="2.8" fill="currentColor" fill-opacity="0.16"/><circle cx="6.5" cy="17.5" r="2.8" fill="currentColor" fill-opacity="0.16"/><path d="M17.5 9.3a8.2 8.2 0 0 1-8.2 8.2"/>',
  chevron: '<path d="m6.5 9.5 5.5 5.5 5.5-5.5"/>',
  up: '<path d="m6 11.5 6-6 6 6"/><path d="M12 18.5v-13"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="3" fill="currentColor" fill-opacity="0.88" stroke="none"/>',
  x: '<path d="M17.5 6.5 6.5 17.5"/><path d="m6.5 6.5 11 11"/>',
  eye: '<path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" fill="currentColor" fill-opacity="0.11"/><circle cx="12" cy="12" r="2.8" fill="currentColor" fill-opacity="0.18"/>',
  pencil:
    '<path d="M16.8 3.6a2.6 2.6 0 1 1 3.6 3.6L8 19.6 3.5 20.5 4.4 16Z" fill="currentColor" fill-opacity="0.14"/>',
  zap: '<path d="M13 2.5 4 13.5h7.5L10.5 21.5 20 10.5h-7.5Z" fill="currentColor" fill-opacity="0.16"/>',
  lock: '<rect x="4" y="10.5" width="16" height="10.5" rx="3" fill="currentColor" fill-opacity="0.14"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  check: '<path d="M19.5 6.5 9.5 16.8 4.8 12.2"/>',
  file: '<path d="M14.5 2.5h-8A2.5 2.5 0 0 0 4 5v14a2.5 2.5 0 0 0 2.5 2.5h11A2.5 2.5 0 0 0 20 19V8Z" fill="currentColor" fill-opacity="0.11"/><path d="M14 2.5V7a1.5 1.5 0 0 0 1.5 1.5H20"/>',
  bot: '<path d="M12 7.5V4.5H8.5"/><rect x="4" y="7.5" width="16" height="12.5" rx="3.5" fill="currentColor" fill-opacity="0.14"/><path d="M2 13.5h2"/><path d="M20 13.5h2"/><circle cx="9.5" cy="13.5" r="1.1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="13.5" r="1.1" fill="currentColor" stroke="none"/>',
  info: '<circle cx="12" cy="12" r="9.2" fill="currentColor" fill-opacity="0.12"/><path d="M12 16v-4"/><circle cx="12" cy="8.2" r="0.9" fill="currentColor" stroke="none"/>',
  history:
    '<path d="M3.5 12a8.5 8.5 0 1 0 8.5-8.5 9 9 0 0 0-6.2 2.5L3.5 8.2"/><path d="M3.5 3.5v4.8h4.8"/><path d="M12 7.5v4.5l3.2 1.8"/>',
  list: '<path d="M10 6.5h10.5"/><path d="M10 12h10.5"/><path d="M10 17.5h10.5"/><path d="m3.5 6.5 1.3 1.3 2.5-2.6"/><path d="m3.5 12 1.3 1.3 2.5-2.6"/><path d="m3.5 17.5 1.3 1.3 2.5-2.6"/>',
  alert:
    '<path d="m20.9 17.6-7.3-13a1.9 1.9 0 0 0-3.2 0l-7.3 13A1.9 1.9 0 0 0 4.7 20.5h14.6a1.9 1.9 0 0 0 1.6-2.9Z" fill="currentColor" fill-opacity="0.14"/><path d="M12 9.5v4"/><circle cx="12" cy="16.8" r="0.95" fill="currentColor" stroke="none"/>',
  wrench:
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.4-3.4a5.8 5.8 0 0 1-7.6 7.6l-6.6 6.6a2.1 2.1 0 0 1-3-3l6.6-6.6a5.8 5.8 0 0 1 7.6-7.6Z" fill="currentColor" fill-opacity="0.13"/>',
  trash:
    '<path d="M4 6.5h16"/><path d="M18.5 6.5V18a2.5 2.5 0 0 1-2.5 2.5H8A2.5 2.5 0 0 1 5.5 18V6.5" fill="currentColor" fill-opacity="0.11"/><path d="M8.5 6.5V5A1.5 1.5 0 0 1 10 3.5h4A1.5 1.5 0 0 1 15.5 5v1.5"/>',
  book: '<path d="M4.5 19.2V5.5A2.5 2.5 0 0 1 7 3h11.5a1.5 1.5 0 0 1 1.5 1.5v15a1.5 1.5 0 0 1-1.5 1.5H7a2.5 2.5 0 0 1-2.5-2.5Z" fill="currentColor" fill-opacity="0.12"/><path d="M4.5 18.5A2.5 2.5 0 0 1 7 16h13"/>',
  refresh:
    '<path d="M3.5 12a8.5 8.5 0 0 1 14.3-6.2L20.5 8"/><path d="M20.5 3.5V8H16"/><path d="M20.5 12a8.5 8.5 0 0 1-14.3 6.2L3.5 16"/><path d="M3.5 20.5V16H8"/>',
  sun: '<circle cx="12" cy="12" r="4.2" fill="currentColor" fill-opacity="0.18"/><path d="M12 2.8v2"/><path d="M12 19.2v2"/><path d="m5.5 5.5 1.4 1.4"/><path d="m17.1 17.1 1.4 1.4"/><path d="M2.8 12h2"/><path d="M19.2 12h2"/><path d="m6.9 17.1-1.4 1.4"/><path d="m18.5 5.5-1.4 1.4"/>',
  moon: '<path d="M12.2 3.4a6.2 6.2 0 0 0 8.4 8.4 8.6 8.6 0 1 1-8.4-8.4Z" fill="currentColor" fill-opacity="0.16"/>',
  monitor:
    '<rect x="2.5" y="3.5" width="19" height="13.5" rx="3.2" fill="currentColor" fill-opacity="0.12"/><path d="M8.5 20.5h7"/><path d="M12 17v3.5"/>',
} as const

export type IconName = keyof typeof PATHS

/** Icon paths are constants of this file, never data. */
export function Icon(props: { name: IconName; size?: 's' | 'xs'; className?: string }) {
  const cls = ['i', props.size, props.className].filter(Boolean).join(' ')
  return (
    <svg
      className={cls}
      viewBox="0 0 24 24"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: PATHS[props.name] }}
    />
  )
}

export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 22 22" aria-hidden="true">
      <defs>
        <linearGradient
          id="wanli-logo-g"
          x1="2"
          y1="1"
          x2="20"
          y2="21"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#6eb5ff" />
          <stop offset="52%" stopColor="#5b8def" />
          <stop offset="100%" stopColor="#8b7cf6" />
        </linearGradient>
        <radialGradient id="wanli-logo-s" cx="28%" cy="18%" r="65%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.34" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="22" height="22" rx="6.5" fill="url(#wanli-logo-g)" />
      <rect width="22" height="22" rx="6.5" fill="url(#wanli-logo-s)" />
      <rect
        x="0.5"
        y="0.5"
        width="21"
        height="21"
        rx="6"
        fill="none"
        stroke="#ffffff"
        strokeOpacity="0.22"
      />
      <path
        d="M5.4 7.6c.8 3.2 1.8 6.4 2.7 6.4s1.7-3.4 2.9-3.4 2 3.4 2.9 3.4 1.9-3.2 2.7-6.4"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.05"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

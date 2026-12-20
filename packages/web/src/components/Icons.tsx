import type { JSX } from '@solidjs/web'

function iconProps(extraClass?: JSX.ClassValue) {
  return {
    class: ['size-4 shrink-0', extraClass] as JSX.ClassValue,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.65',
    'stroke-linecap': 'round' as const,
    'stroke-linejoin': 'round' as const,
    'aria-hidden': 'true' as const,
  }
}

export function IconChevronRight(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  )
}

export function IconChevronLeft(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="m15 18-6-6 6-6" />
    </svg>
  )
}

export function IconChevronDown(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

export function IconPlus(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

export function IconClose(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

export function IconSettings(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  )
}

export function IconTrash(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    </svg>
  )
}

export function IconUpload(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M12 15V4" />
      <path d="m7 9 5-5 5 5" />
      <path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
    </svg>
  )
}

export function IconLocate(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
      <path d="M9 13h6" />
      <path d="M9 17h4" />
    </svg>
  )
}

export function IconPaperclip(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  )
}

export function IconCheck(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}

export function IconHome(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M3 10.5 12 3l9 7.5" />
      <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
    </svg>
  )
}

export function IconEye(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

export function IconDownload(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
    </svg>
  )
}

export function IconBook(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
    </svg>
  )
}

export function IconSearch(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

export function IconDesk(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M12 4v16" />
    </svg>
  )
}

export function IconArrowLeft(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M19 12H5" />
      <path d="m12 19-7-7 7-7" />
    </svg>
  )
}

export function IconSplit(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M13 4v16" />
      <path d="M8 10v4" />
      <path d="M6 12h4" />
    </svg>
  )
}

export function IconBookmark(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z" />
    </svg>
  )
}

export function IconCommand(props: { class?: JSX.ClassValue }) {
  return (
    <svg {...iconProps(props.class)}>
      <path d="m7 9 5 3-5 3" />
      <path d="M13 15h4" />
      <rect x="3" y="4" width="18" height="16" rx="2" />
    </svg>
  )
}

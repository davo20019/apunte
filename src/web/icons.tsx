import type { JSX } from "preact";

interface IconProps {
  size?: number;
  class?: string;
}

function Svg({
  size = 20,
  class: cls,
  children,
}: IconProps & { children: JSX.Element | JSX.Element[] }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class={cls}
    >
      {children}
    </svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <Svg size={props.size ?? 16} class={props.class}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Svg>
  );
}

export function IconClear(props: IconProps) {
  return (
    <Svg size={props.size ?? 15} class={props.class}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Svg>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </Svg>
  );
}

export function IconSettings(props: IconProps) {
  return (
    <Svg size={props.size ?? 19} class={props.class}>
      <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1Z" />
    </Svg>
  );
}

export function IconFolder(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.17a2 2 0 0 1 1.42.59L11.5 7h7A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z" />
    </Svg>
  );
}

export function IconChevron(props: IconProps) {
  return (
    <Svg size={props.size ?? 16} class={props.class}>
      <path d="m9 6 6 6-6 6" />
    </Svg>
  );
}

export function IconBack(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <path d="m15 18-6-6 6-6" />
    </Svg>
  );
}

export function IconMore(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconEdit(props: IconProps) {
  return (
    <Svg size={props.size ?? 17} class={props.class}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Svg>
  );
}

export function IconTrash(props: IconProps) {
  return (
    <Svg size={props.size ?? 17} class={props.class}>
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    </Svg>
  );
}

export function IconKey(props: IconProps) {
  return (
    <Svg size={props.size ?? 18} class={props.class}>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m21 2-9.6 9.6" />
      <path d="m15.5 7.5 3 3L22 7l-3-3" />
    </Svg>
  );
}

export function IconDownload(props: IconProps) {
  return (
    <Svg size={props.size ?? 17} class={props.class}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m7 10 5 5 5-5" />
      <path d="M12 15V3" />
    </Svg>
  );
}

export function IconSparkle(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      class={props.class}
    >
      <path d="M8 1.2 9.7 6.3 14.8 8 9.7 9.7 8 14.8 6.3 9.7 1.2 8 6.3 6.3Z" />
    </svg>
  );
}

export function IconMark({ size = 40 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <rect width="40" height="40" rx="10" fill="currentColor" fill-opacity="0.08" />
      <rect x="11" y="12.5" width="14" height="2.4" rx="1.2" fill="currentColor" />
      <rect
        x="11"
        y="18.8"
        width="18"
        height="2.4"
        rx="1.2"
        fill="currentColor"
        fill-opacity="0.48"
      />
      <rect
        x="11"
        y="25.1"
        width="11"
        height="2.4"
        rx="1.2"
        fill="currentColor"
        fill-opacity="0.32"
      />
    </svg>
  );
}

export function IconHeading(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <path d="M6 4v16" />
      <path d="M18 4v16" />
      <path d="M6 12h12" />
    </Svg>
  );
}

export function IconList(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <path d="M9 6h11" />
      <path d="M9 12h11" />
      <path d="M9 18h11" />
      <circle cx="4.5" cy="6" r="0.6" />
      <circle cx="4.5" cy="12" r="0.6" />
      <circle cx="4.5" cy="18" r="0.6" />
    </Svg>
  );
}

export function IconChecklist(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <rect x="3" y="4" width="6" height="6" rx="1.5" />
      <path d="m4.5 16 1.5 1.5 3-3" />
      <path d="M13 7h8" />
      <path d="M13 16h8" />
    </Svg>
  );
}

export function IconBold(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <path d="M7 4h6a4 4 0 0 1 0 8H7Z" />
      <path d="M7 12h7a4 4 0 0 1 0 8H7Z" />
    </Svg>
  );
}

export function IconLink(props: IconProps) {
  return (
    <Svg size={props.size ?? 20} class={props.class}>
      <path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" />
    </Svg>
  );
}

export function IconLock(props: IconProps) {
  return (
    <Svg size={props.size ?? 16} class={props.class}>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </Svg>
  );
}

export function IconUnlock(props: IconProps) {
  return (
    <Svg size={props.size ?? 16} class={props.class}>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 7.4-2" />
    </Svg>
  );
}

export function IconGrid(props: IconProps) {
  return (
    <Svg size={props.size ?? 19} class={props.class}>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.75" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.75" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.75" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.75" />
    </Svg>
  );
}

export function IconRows(props: IconProps) {
  return (
    <Svg size={props.size ?? 19} class={props.class}>
      <path d="M4 6.5h16" />
      <path d="M4 12h16" />
      <path d="M4 17.5h16" />
    </Svg>
  );
}

export function IconPin(props: IconProps) {
  return (
    <Svg size={props.size ?? 17} class={props.class}>
      <path d="M12 16v5" />
      <path d="M8 3h8" />
      <path d="M9.5 3v5.5L6 13v3h12v-3l-3.5-4.5V3" />
    </Svg>
  );
}

export function IconUnpin(props: IconProps) {
  return (
    <Svg size={props.size ?? 17} class={props.class}>
      <path d="M12 16v5" />
      <path d="M8 3h8" />
      <path d="M14.5 3v5.5L18 13v3H8" />
      <path d="M9.5 3v2.5M8.2 10.2 6 13v3" />
      <path d="m3 3 18 18" />
    </Svg>
  );
}

import type { ReactElement } from "react";

const PATHS = {
  text: <path d="M4 7V5h12v2M10 5v10M8 15h4" />,
  number: <path d="M7 3 5.5 17M14.5 3 13 17M3.5 7.5h13M3 12.5h13" />,
  date: <path d="M4 5.5h12v10.5H4zM4 9h12M7 3.5v3M13 3.5v3" />,
  boolean: <path d="M6 6.5h8a3.5 3.5 0 0 1 0 7H6a3.5 3.5 0 0 1 0-7zM6 8.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2z" />,
  currency: <path d="M13 6.5c-.6-1-1.7-1.5-3-1.5-1.7 0-3 .9-3 2.3 0 3.2 6 1.9 6 5.1 0 1.4-1.3 2.4-3 2.4-1.4 0-2.6-.6-3.2-1.6M10 3v2M10 15v2" />,
  percent: <path d="M15 5 5 15M6.5 5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM13.5 12a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z" />,
  funnel: <path d="M3.5 4.5h13l-4 5.5h-5zM7.5 10h5l-1.5 5.5h-2z" />,
  treemap: <path d="M3.5 4.5h13v11h-13zM10.5 4.5v11M10.5 10h6M6.5 4.5v11" />,
  waterfall: <path d="M3.5 16.5h13M4.5 14V9h2.5v5M8.5 9V6h2.5v3M12.5 6v4h2.5V6" />,
  gauge: <path d="M3.5 13.5a6.5 6.5 0 0 1 13 0M10 13.5l3-4M10 13.5h.01" />,
  heatmap: <path d="M3.5 4.5h13v11h-13zM3.5 8.2h13M3.5 11.8h13M7.8 4.5v11M12.2 4.5v11" />,
  pivot: <path d="M3.5 4.5h13v11h-13zM3.5 8h13M7.5 4.5v11M7.5 11.5h9M12 8v7.5" />,
  map: <path d="M3.5 5.5 7.5 4l5 1.5 4-1.5v10.5l-4 1.5-5-1.5-4 1.5zM7.5 4v10.5M12.5 5.5V16" />,
  geo: <path d="M10 17s-5-4.6-5-8.5a5 5 0 0 1 10 0C15 12.4 10 17 10 17zM10 6.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4z" />,
  undo: <path d="M7.5 4.5 3.5 8.5l4 4M3.5 8.5h8a4.5 4.5 0 0 1 0 9H8" />,
  redo: <path d="m12.5 4.5 4 4-4 4M16.5 8.5h-8a4.5 4.5 0 0 0 0 9H12" />,
  plus: <path d="M10 4v12M4 10h12" />,
  upload: <path d="M10 13V4M6.5 7.5 10 4l3.5 3.5M4 13.5v2h12v-2" />,
  download: <path d="M10 4v9M6.5 9.5 10 13l3.5-3.5M4 13.5v2h12v-2" />,
  trash: <path d="M4.5 6h11M8 6V4h4v2M6 6l.6 10h6.8L14 6" />,
  x: <path d="m5 5 10 10M15 5 5 15" />,
  refresh: <path d="M15.5 9A5.5 5.5 0 0 0 5.2 7M4.5 11a5.5 5.5 0 0 0 10.3 2M5 3.5V7h3.5M15 16.5V13h-3.5" />,
  warning: <path d="M10 3.5 2.5 16.5h15zM10 8.5v3.5M10 14.2v.1" />,
  table: <path d="M3.5 4.5h13v11h-13zM3.5 8.5h13M8 4.5v11" />,
  chevron: <path d="m7 5 5 5-5 5" />,
  database: <path d="M4 5.5c0-1.2 2.7-2 6-2s6 .8 6 2-2.7 2-6 2-6-.8-6-2zM4 5.5v9c0 1.2 2.7 2 6 2s6-.8 6-2v-9M4 10c0 1.2 2.7 2 6 2s6-.8 6-2" />,
  server: <path d="M3.5 4h13v5h-13zM3.5 11h13v5h-13zM6 6.5h2M6 13.5h2" />,
  edit: <path d="m12.5 4.5 3 3L7 16H4v-3zM11 6l3 3" />,
  check: <path d="m4.5 10.5 3.5 3.5 7.5-8" />,
  chevronDown: <path d="m5.5 8 4.5 4.5L14.5 8" />,
  search: <path d="M9 3.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM13 13l3.5 3.5" />,
  copy: <path d="M7.5 7.5h9v9h-9zM4 12.5V3.5h9" />,
  arrowUp: <path d="M10 16V4.5M5.5 9 10 4.5 14.5 9" />,
  arrowDown: <path d="M10 4v11.5M5.5 11 10 15.5 14.5 11" />,
  grip: <path d="M7.5 5v.01M7.5 10v.01M7.5 15v.01M12.5 5v.01M12.5 10v.01M12.5 15v.01" strokeWidth={2.2} />,
  more: <path d="M5 10h.01M10 10h.01M15 10h.01" strokeWidth={2.4} />,
  sparkle: <path d="m10 3.5 1.7 4.8 4.8 1.7-4.8 1.7L10 16.5l-1.7-4.8L3.5 10l4.8-1.7z" />,
  bar: <path d="M4.5 16.5v-6M10 16.5v-12M15.5 16.5v-8" />,
  line: <path d="M3.5 4v12.5h13M6.5 13l3.2-4 2.6 2.2L16 6.5" />,
  area: <path d="M3.5 4v12.5h13M5.5 14.5v-2l3.5-4 3 2.5 3.5-4.5v8z" />,
  combo: <path d="M3.5 16.5h13M5.5 16.5v-4M10 16.5v-6M14.5 16.5v-3M4.5 9l5-4 5 2.5" />,
  scatter: (
    <g>
      <path d="M3.5 4v12.5h13" />
      <path d="M7 12.5h.01M9.5 9.5h.01M12.5 11h.01M14.5 6.5h.01M11.5 6.5h.01" strokeWidth={2.6} />
    </g>
  ),
  histogram: <path d="M3 16.5h14M4 16.5v-4.5h3v4.5M7 16.5V8h3v8.5M10 16.5V4.5h3v12M13 16.5v-7h3v7" />,
  boxplot: <path d="M6.5 4v3M5 4h3M4.5 7h4v5.5h-4zM4.5 9.8h4M6.5 12.5V16M5 16h3M13.5 5.5v3M12 5.5h3M11.5 8.5h4V14h-4zM11.5 11.2h4M13.5 14v2.5M12 16.5h3" />,
  pie: <path d="M10 3.5v6.5h6.5A6.5 6.5 0 1 1 10 3.5zM12.5 3.9a6.5 6.5 0 0 1 3.6 3.6h-3.6z" />,
  scorecard: <path d="M3.5 5h13v10h-13zM6.5 9h4M6.5 12h7" />,
  sliders: <path d="M4 6h6M14 6h2M4 14h2M10 14h6M12 4v4M8 12v4" />,
  filter: <path d="M3.5 5h13l-5 6v4.5l-3 1.5v-6z" />,
  dropdown: <path d="M3.5 6h13v8h-13zM11.5 9.5l1.5 1.5 1.5-1.5" />,
  multiselect: <path d="M3.5 5.5l1.5 1.5 2.5-3M10 5.5h6.5M3.5 11.5l1.5 1.5 2.5-3M10 11.5h6.5M10 16h6.5" />,
  inputBox: <path d="M3.5 6.5h13v7h-13zM6.5 9v2" />,
  slider: <path d="M3.5 10h13M7 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM13 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z" />,
  checkbox: <path d="M4.5 4.5h11v11h-11zM7.2 10l2 2 3.6-4" />,
  drill: <path d="M10 3.5v9M6.5 9 10 12.5 13.5 9M4.5 16.5h11" />,
  panelLeft: <path d="M3.5 4.5h13v11h-13zM8 4.5v11" />,
  panelRight: <path d="M3.5 4.5h13v11h-13zM12 4.5v11" />,
  page: <path d="M5.5 3.5h6l3 3v10h-9zM11.5 3.5v3h3" />,
  rectangle: <path d="M3.5 5.5h13v9h-13z" />,
  image: <path d="M3.5 4.5h13v11h-13zM3.5 13l4-4 3.5 3.5 2-2 3.5 3.5M12.5 7.8v.1" />,
  ellipse: <ellipse cx="10" cy="10" rx="6.5" ry="5" />,
  lineTool: <path d="M4 15.5 16 4.5" />,
  arrowRight: <path d="M3.5 10h13M12 5.5 16.5 10 12 14.5" />,
  arrowLeft: <path d="M16.5 10h-13M8 5.5 3.5 10 8 14.5" />,
  clock: <path d="M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM10 6.5V10l2.5 1.5" />,
  lock: <path d="M5 9.5h10v7H5zM7 9.5V7a3 3 0 0 1 6 0v2.5" />,
  unlock: <path d="M5 9.5h10v7H5zM7 9.5V7a3 3 0 0 1 5.6-1.5" />,
  layers: <path d="M10 3.5 16.5 7 10 10.5 3.5 7zM3.5 10.5 10 14l6.5-3.5M3.5 13.5 10 17l6.5-3.5" />,
  alignLeftEdge: <path d="M3.5 3.5v13M6.5 6h9v3h-9zM6.5 11h6v3h-6z" />,
  alignCenterH: <path d="M10 3.5v13M5.5 6h9v3h-9zM7 11h6v3H7z" />,
  alignRightEdge: <path d="M16.5 3.5v13M4.5 6h9v3h-9zM7.5 11h6v3h-6z" />,
  alignTopEdge: <path d="M3.5 3.5h13M6 6.5v9h3v-9zM11 6.5v6h3v-6z" />,
  alignMiddleV: <path d="M3.5 10h13M6 5.5v9h3v-9zM11 7v6h3V7z" />,
  alignBottomEdge: <path d="M3.5 16.5h13M6 4.5v9h3v-9zM11 7.5v6h3v-6z" />,
  distributeH: <path d="M3.5 4v12M16.5 4v12M8 6.5h4v7H8z" />,
  distributeV: <path d="M4 3.5h12M4 16.5h12M6.5 8h7v4h-7z" />,
  group: <path d="M3.5 6V3.5H6M14 3.5h2.5V6M16.5 14v2.5H14M6 16.5H3.5V14M6.5 6.5h4v4h-4zM9.5 9.5h4v4h-4z" />,
  ungroup: <path d="M4 4.5h5.5v5.5H4zM10.5 10h5.5v5.5h-5.5z" />,
  bringToFront: <path d="M4.5 4h11M10 16V7M6.5 10.5 10 7l3.5 3.5" />,
  bringForward: <path d="M10 15.5v-11M6.5 8 10 4.5 13.5 8" />,
  sendBackward: <path d="M10 4.5v11M6.5 12 10 15.5 13.5 12" />,
  sendToBack: <path d="M4.5 16h11M10 4v9M6.5 9.5 10 13l3.5-3.5" />,
  clipboard: <path d="M7 4.5h6v2H7zM6 5.5H4.5v11h11v-11H14" />,
  paintbrush: <path d="M14 3.5 16.5 6 10 12.5 7.5 10zM7.5 12.5c-1.4 0-2.5.9-2.5 2.2 0 .6-.4 1.1-1.2 1.3 1.4.5 3.7.4 5-.9.7-.7.7-1.9 0-2.6" />,
  logOut: <path d="M8.5 4.5H5a1.5 1.5 0 0 0-1.5 1.5v8A1.5 1.5 0 0 0 5 15.5h3.5M12.5 6.5 16 10l-3.5 3.5M8 10h8" />,
  divider: <path d="M3.5 10h13M3.5 6v8M16.5 6v8" />,
  bold: <path d="M6 4.5h4.5a3 3 0 0 1 0 5.5H6zM6 10h5.5a3 3 0 0 1 0 5.5H6z" strokeWidth={1.8} />,
  italic: <path d="M9 4.5h6M5 15.5h6M12 4.5 8 15.5" />,
  link: <path d="M8.5 11.5 11.5 8.5M7 9l-2 2a2.8 2.8 0 0 0 4 4l2-2M13 11l2-2a2.8 2.8 0 0 0-4-4L9 7" />,
  list: <path d="M8 5.5h8.5M8 10h8.5M8 14.5h8.5M4 5.5h.5M4 10h.5M4 14.5h.5" strokeWidth={1.7} />,
  alignLeft: <path d="M3.5 5.5h13M3.5 9.5h9M3.5 13.5h11" />,
  alignCenter: <path d="M3.5 5.5h13M5.5 9.5h9M4.5 13.5h11" />,
  alignRight: <path d="M3.5 5.5h13M7.5 9.5h9M5.5 13.5h11" />,
  code: <path d="M7 6 3 10l4 4M13 6l4 4-4 4" />,
  external: <path d="M11 4h5v5M16 4l-7 7M14 11.5V15a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3.5" />,
  printer: <path d="M6 8V3.5h8V8M6 14H4.5A1.5 1.5 0 0 1 3 12.5v-3A1.5 1.5 0 0 1 4.5 8h11A1.5 1.5 0 0 1 17 9.5v3a1.5 1.5 0 0 1-1.5 1.5H14M6 11.5h8v5H6z" />,
  eye: (
    <g>
      <path d="M2.5 10s3-5 7.5-5 7.5 5 7.5 5-3 5-7.5 5-7.5-5-7.5-5z" />
      <circle cx="10" cy="10" r="2.2" />
    </g>
  ),
  eyeOff: (
    <g>
      <path d="M3.5 3.5 16.5 16.5" />
      <path d="M8.5 5.2A7.7 7.7 0 0 1 10 5c4.5 0 7.5 5 7.5 5a13 13 0 0 1-2.6 3.1M5.7 6.5A12.8 12.8 0 0 0 2.5 10s3 5 7.5 5c1.1 0 2.1-.3 3-.7" />
    </g>
  ),
} satisfies Record<string, ReactElement>;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      {PATHS[name]}
    </svg>
  );
}

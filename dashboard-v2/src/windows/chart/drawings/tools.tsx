import type { ReactNode } from 'react'
import type { DrawingKind } from 'lightweight-charts-drawing'

/** The tools on the bar, in the order a trader reaches for them. */
export const BAR_TOOLS: { kind: DrawingKind; label: string; icon: ReactNode }[] = [
  { kind: 'trend-line', label: 'Trend line', icon: <><path d="M4 12 12 4" /><circle cx="3" cy="13" r="1.5" /><circle cx="13" cy="3" r="1.5" /></> },
  { kind: 'horizontal-line', label: 'Horizontal line', icon: <><path d="M1 8h5M10 8h5" /><circle cx="8" cy="8" r="1.7" /></> },
  { kind: 'horizontal-ray', label: 'Horizontal ray', icon: <><path d="M4.5 8H15" /><circle cx="2.8" cy="8" r="1.7" /></> },
  { kind: 'vertical-line', label: 'Vertical line', icon: <><path d="M8 1v5M8 10v5" /><circle cx="8" cy="8" r="1.7" /></> },
  { kind: 'parallel-channel', label: 'Parallel channel', icon: <path d="M1 10 11 2M5 14 15 6" /> },
  { kind: 'rectangle', label: 'Rectangle', icon: <rect x="2" y="4" width="12" height="8" /> },
  { kind: 'fib-retracement', label: 'Fibonacci retracement', icon: <path d="M2 3h12M2 6.5h12M2 9.5h12M2 13h12M4 13 12 3" /> },
  { kind: 'long-position', label: 'Long position: entry, stop and target', icon: <><path d="M2 9.5h12" /><path d="M2 2h12v7.5H2z" fill="currentColor" fillOpacity=".25" stroke="none" /><path d="M8 8V3.5M5.8 5.5 8 3.3l2.2 2.2M2 13.5h12" /></> },
  { kind: 'short-position', label: 'Short position: entry, stop and target', icon: <><path d="M2 6.5h12" /><path d="M2 6.5h12V14H2z" fill="currentColor" fillOpacity=".25" stroke="none" /><path d="M8 8v4.5M5.8 10.5 8 12.7l2.2-2.2M2 2.5h12" /></> },
  { kind: 'date-and-price-range', label: 'Measure price and time', icon: <><path d="M2 2v12h12" /><path d="M5 11 12 4M8.5 4H12v3.5" /></> },
  { kind: 'anchored-vwap', label: 'Anchored VWAP', icon: <><path d="M3 2v12" /><path d="M3 11c3 0 3-5 6-5 2.5 0 3 2 5 2" /></> },
  { kind: 'fixed-range-volume-profile', label: 'Volume profile of a range', icon: <path d="M2 2v12M2 3.5h5M2 6.5h10M2 9.5h8M2 12.5h4" /> },
  { kind: 'arrow', label: 'Arrow', icon: <path d="M3 13 13 3M7 3h6v6" /> },
  { kind: 'brush', label: 'Brush', icon: <path d="M2 12c2-1 2-6 4-6s1 5 3 5 2-6 5-7" /> },
  { kind: 'text', label: 'Text', icon: <path d="M3 4V2.5h10V4M8 2.5v11M6 13.5h4" /> },
]

/** The rest, by name. Pictures, icons and tables need editors of their own and are left
 *  out, and so is the ghost feed: it draws candles that never traded. */
export const MORE_TOOLS: { group: string; tools: [DrawingKind, string][] }[] = [
  { group: 'Lines', tools: [['ray', 'Ray'], ['extended-line', 'Extended line'], ['info-line', 'Info line'], ['trend-angle', 'Trend angle'], ['cross-line', 'Cross line']] },
  { group: 'Channels', tools: [['regression-trend', 'Regression trend'], ['flat-top-bottom', 'Flat top or bottom'], ['disjoint-channel', 'Disjoint channel'], ['fib-channel', 'Fib channel']] },
  { group: 'Fibonacci', tools: [['trend-based-fib-extension', 'Fib extension'], ['fib-time-zone', 'Fib time zones'], ['trend-based-fib-time', 'Fib time, trend based'], ['fib-speed-resistance-fan', 'Fib fan'], ['fib-speed-resistance-arcs', 'Fib arcs'], ['fib-circles', 'Fib circles'], ['fib-wedge', 'Fib wedge'], ['fib-spiral', 'Fib spiral']] },
  { group: 'Pitchforks', tools: [['pitchfork', 'Pitchfork'], ['schiff-pitchfork', 'Schiff'], ['modified-schiff-pitchfork', 'Modified Schiff'], ['inside-pitchfork', 'Inside'], ['pitchfan', 'Pitchfan']] },
  { group: 'Ranges and volume', tools: [['price-range', 'Price range'], ['date-range', 'Time range'], ['anchored-volume-profile', 'Anchored volume profile'], ['position-forecast', 'Forecast'], ['bar-pattern', 'Bar pattern']] },
  { group: 'Shapes', tools: [['circle', 'Circle'], ['ellipse', 'Ellipse'], ['triangle', 'Triangle'], ['rotated-rectangle', 'Rotated rectangle'], ['polyline', 'Polyline'], ['path', 'Path'], ['curve', 'Curve'], ['double-curve', 'Double curve'], ['arc', 'Arc'], ['sector', 'Sector'], ['highlighter', 'Highlighter']] },
  { group: 'Notes and marks', tools: [['note', 'Note'], ['callout', 'Callout'], ['comment', 'Comment'], ['pin', 'Pin'], ['price-note', 'Price note'], ['signpost', 'Signpost'], ['price-label', 'Price label'], ['flag-mark', 'Flag'], ['arrow-marker', 'Arrow marker'], ['arrow-mark-up', 'Arrow up'], ['arrow-mark-down', 'Arrow down']] },
  { group: 'Patterns', tools: [['abcd-pattern', 'ABCD'], ['xabcd-pattern', 'XABCD'], ['cypher-pattern', 'Cypher'], ['head-and-shoulders', 'Head and shoulders'], ['triangle-pattern', 'Triangle pattern'], ['three-drives-pattern', 'Three drives']] },
  { group: 'Elliott waves', tools: [['elliott-impulse', 'Impulse 12345'], ['elliott-correction', 'Correction ABC'], ['elliott-triangle', 'Triangle ABCDE'], ['elliott-double-combo', 'Double combo WXY'], ['elliott-triple-combo', 'Triple combo WXYXZ']] },
  { group: 'Gann and cycles', tools: [['gann-fan', 'Gann fan'], ['gann-box', 'Gann box'], ['gann-square', 'Gann square'], ['gann-square-fixed', 'Gann square, fixed'], ['cyclic-lines', 'Cyclic lines'], ['time-cycles', 'Time cycles'], ['sine-line', 'Sine line']] },
]
const NAMES = new Map<DrawingKind, string>([
  ...BAR_TOOLS.map(t => [t.kind, t.label.split(':')[0]] as const), ...MORE_TOOLS.flatMap(g => g.tools),
])
export const toolName = (k: DrawingKind) => NAMES.get(k) ?? k

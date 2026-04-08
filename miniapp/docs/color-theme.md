# Color Theme — Appointment Booking (from Figma)

## Color Palette

| Role | Tailwind Class | Hex Value | CSS Variable | Usage |
|---|---|---|---|---|
| **Primary** | `blue-600` | `#2563eb` | `--primary` | Header gradient start, icons, selected time slot bg, active language toggle text, submit button bg |
| **Primary dark** | `blue-700` | `#1d4ed8` | `--primary-gradient` | Header gradient end, submit hover |
| **Primary focus** | `blue-500` | `#3b82f6` | `--primary-focus` | Input focus ring |
| **Highlight** | `blue-600/10` | `#2563eb1a` | `--highlight` | Subtle highlight backgrounds |
| **Page background** | `gray-50` | `#f9fafb` | `--background` | Main page bg, calendar container, time slot hover |
| **Disabled** | `gray-300` | `#d1d5db` | `--disabled` | Disabled submit button |
| **Header text** | `white` | `#ffffff` | — | All text on blue header |
| **Glass overlay** | `white/10`, `white/20`, `white/30` | — | — | Language toggle bg + hover states |

## Standard Tailwind Colors (no CSS variable needed)

These use default Tailwind values and are not remapped:

| Role | Tailwind Class | Hex Value | Usage |
|---|---|---|---|
| Label text | `gray-700` | `#374151` | Form field labels |
| Secondary text | `gray-600` | `#4b5563` | Time slot period label |
| Input border | `gray-300` | `#d1d5db` | Form input borders |
| Slot border | `gray-200` | `#e5e7eb` | Unselected time slot borders |
| Warning bg | `amber-50` | `#fffbeb` | Saturday note background |
| Warning border | `amber-200` | `#fde68a` | Saturday note border |
| Warning text | `amber-800` | `#92400e` | Saturday note text |

## CSS Variables (app.scss)

```css
:root {
  --primary: #2563eb;           /* blue-600 */
  --primary-gradient: #1d4ed8;  /* blue-700 */
  --primary-focus: #3b82f6;     /* blue-500 */
  --highlight: #2563eb1a;       /* blue-600 at 10% opacity */
  --background: #f9fafb;        /* gray-50 */
  --disabled: #d1d5db;          /* gray-300 */
}
```

## Tailwind Config Mappings (tailwind.config.js)

```js
colors: {
  primary: "var(--primary)",
  "primary-gradient": "var(--primary-gradient)",
  "primary-focus": "var(--primary-focus)",
  highlight: "var(--highlight)",
  background: "var(--background)",
  disabled: "var(--disabled)",
}
```

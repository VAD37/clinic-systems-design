# Figma Design Overview — Appointment Booking

Source: `figma_design/src/app/components/AppointmentBooking.tsx`

## What It Is

A single-page appointment booking form for a clinic. Built with React + Tailwind CSS + lucide-react icons + react-day-picker.

## Layout (top to bottom)

### 1. Header (gradient blue bar)
- Blue gradient background (`from-blue-600 to-blue-700`)
- Title: "Dat Lich Kham" / "Book Appointment"
- Language toggle (Vietnamese / English) inside a frosted glass card

### 2. Date Selection
- Calendar icon + "Chon Ngay" label
- Full `DayPicker` calendar component (from `react-day-picker`)
- Disables: Sundays + past dates
- Saturday special handling: morning slots only

### 3. Time Slot Selection (appears after date selected)
- Clock icon + "Chon Gio Kham" label
- Saturday note (amber warning box): clinic only works morning
- 3-column grid of time buttons
- Weekdays: afternoon slots `['16:30', '17:00', '17:30', '18:00', '18:30', '19:00']`
- Saturday: morning slots `['09:00', '09:30', '10:00', '10:30', '11:00', '11:30']`
- Selected slot = blue filled, others = white bordered

### 4. Personal Information Form
- User icon + "Thong Tin Ca Nhan" label
- Fields:
  - Name (text, required) — User icon
  - Phone (tel, required) — Phone icon
  - Address (text, required) — MapPin icon
  - Symptoms (textarea, required) — FileText icon
  - Additional Help (textarea, optional) — HelpCircle icon
- Each field has: icon + label above, rounded-lg bordered input below

### 5. Submit Button
- Full-width blue button: "Dat Lich Hen"
- Disabled until date + time selected
- Disabled state = gray

## Bilingual Support
- `translations` object with `vi` and `en` keys
- All labels switchable at runtime via state

## Business Logic
- Saturday: morning only (9:00-12:00)
- Weekdays: afternoon only (16:30-19:00)
- Sunday: disabled entirely
- Past dates: disabled

## Dependencies Used
| Package | Used For | Already in miniapp? |
|---|---|---|
| `react` | Core | Yes |
| `lucide-react` | Icons (Calendar, Clock, User, Phone, MapPin, FileText, HelpCircle, Globe) | **No** — need to install or replace with SVG/inline icons |
| `react-day-picker` | Calendar date picker | **No** — need to install |
| `react-day-picker/dist/style.css` | Calendar styles | **No** |

## Theme / Colors (from figma `theme.css`)
The Figma export uses a shadcn/ui-style CSS variable system:
```css
--background: #ffffff
--foreground: oklch(0.145 0 0)  /* near-black */
--primary: #030213              /* dark navy — NOT the same as miniapp --primary */
--border: rgba(0, 0, 0, 0.1)
--input-background: #f3f3f5
--muted: #ececf0
--muted-foreground: #717182
--destructive: #d4183d
--radius: 0.625rem
```

**However**, the actual component uses hardcoded Tailwind blue classes (`blue-600`, `blue-700`, `blue-500`), not theme variables. The component's real color scheme is:
- Primary action: `blue-600` / `blue-700`
- Backgrounds: `white`, `gray-50`
- Borders: `gray-200`, `gray-300`
- Warning: `amber-50`, `amber-200`, `amber-800`
- Disabled: `gray-300`

## UI Components from figma_design (NOT needed)
The `figma_design/src/app/components/ui/` folder contains 40+ shadcn/ui components. These are generic Figma export boilerplate and are **not used** by AppointmentBooking.tsx. Only the main component matters.

## Migration Notes for Miniapp
1. The component is self-contained — single file, local state only
2. Replace `lucide-react` icons with inline SVGs or simple text icons to avoid adding a dependency
3. `react-day-picker` is the main new dependency needed (lightweight, ~15KB)
4. Map Figma's blue palette to miniapp's `--primary` CSS variable for consistency
5. The form currently logs to console — will later POST to clinic backend API
6. Language toggle can be simplified to Vietnamese-only for initial version

// ============================================================================
// Global text constants for the entire miniapp.
// Edit this file to update any visible string or verify translations.
// Each constant is annotated with the file/component where it is rendered.
// ============================================================================

// ── App-wide / shared ─────────────────────────────────────────────────────────

/** components/header.tsx — greeting shown next to the clinic name in the main header */
export const TEXT_HEADER_GREETING = 'Xin Chào';

/** pages/home/index.tsx — small subtitle rendered under the clinic name icon */
export const TEXT_HOME_SUBTITLE = 'Đặt lịch khám trực tuyến';

/** pages/home/index.tsx — text on the primary CTA button that navigates to booking */
export const TEXT_HOME_BOOK_BUTTON = 'Đặt Lịch Khám';

/** pages/404.tsx — toast error message shown when a route is not found */
export const TEXT_404_NOT_FOUND = 'Trang không tồn tại';

// ── Confirmation dialog (appointment submit flow) ─────────────────────────────

/** Dialog overlay — spinner screen shown while the API calls are in flight */
export const TEXT_DIALOG_PENDING_TITLE = 'Đang xử lý lịch hẹn...';
export const TEXT_DIALOG_PENDING_SUBTITLE = 'Vui lòng chờ trong giây lát';

/** Dialog overlay — success screen shown after both API calls complete (or timeout) */
export const TEXT_DIALOG_SUCCESS_TITLE = 'Đặt lịch thành công!';
export const TEXT_DIALOG_SUCCESS_SUBTITLE = 'Phòng khám sẽ nhắn tin xác nhận sớm nhất có thể.';
export const TEXT_DIALOG_SUCCESS_CLOSE = 'Đóng';

/** Dialog overlay — shown only when BOTH submit destinations fail */
export const TEXT_DIALOG_FAILURE_TITLE = 'Yêu cầu chưa được ghi nhận.';
export const TEXT_DIALOG_FAILURE_SUBTITLE = 'Vui lòng chat Zalo để được hỗ trợ thêm.';
export const TEXT_DIALOG_FAILURE_SUPPORT = 'Chat Zalo hỗ trợ';

// ── Route titles (rendered in Zalo's native top bar via router handle.title) ──

/** router.tsx — Zalo native header title for the appointment booking page (/appointment) */
export const APPOINTMENT_ROUTE_TITLE = 'Đặt Lịch Khám';

// ── Appointment page — bilingual (VI / EN) ────────────────────────────────────
// Keyed by label so both languages sit side-by-side for easy comparison.
// Usage in component: TRANSLATIONS.selectDate[language]

export const TRANSLATIONS = {
  /** Calendar section heading — inline next to the language toggle */
  selectDate: {
    vi: 'Chọn Ngày Khám',
    en: 'Select Appointment Date',
  },

  /** Time slot section heading */
  selectTime: {
    vi: 'Chọn Giờ Khám',
    en: 'Select Time Slot',
  },

  /** Patient information section heading */
  patientInfo: {
    vi: 'Thông Tin Người Khám',
    en: 'Patient Information',
  },

  /** Label + placeholder for the patient name input */
  name: {
    vi: 'Tên người khám',
    en: 'Patient name',
  },


  /** Label + placeholder for the phone number input */
  phone: {
    vi: 'Số liên lạc',
    en: 'Contact number',
  },

  /** Helper text shown under phone input with accepted examples */
  phoneHint: {
    vi: '0912345678, +84912345678',
    en: '0912345678, +84912345678',
  },

  /** Label + placeholder for the address input */
  address: {
    vi: 'Địa chỉ',
    en: 'Address',
  },

  /** Label + placeholder for the symptoms textarea */
  symptoms: {
    vi: 'Triệu chứng',
    en: 'Symptoms',
  },

  /** Label for the additional notes textarea */
  additionalHelp: {
    vi: 'Ghi chú thêm',
    en: 'Additional notes',
  },

  /** Placeholder inside the additional notes textarea */
  additionalHelpPlaceholder: {
    vi: 'Gửi thêm hồ sơ, hình ảnh qua zalo nếu cần tư vấn thêm',
    en: 'Send related files or images via chatbox for further consultation',
  },

  /** Submit / confirm booking button */
  submit: {
    vi: 'Đặt Lịch Hẹn',
    en: 'Book Appointment',
  },

  /** Browser native validation tooltip shown on required fields when empty */
  validationRequired: {
    vi: 'Vui lòng điền thông tin này',
    en: 'Please fill in this field',
  },

  /** Browser native validation tooltip shown on required textarea when empty */
  validationRequiredTextarea: {
    vi: 'Vui lòng mô tả lý do khám',
    en: 'Please describe your reason for visit',
  },

  /** Soft warning shown when phone format looks unusual (does not block submit) */
  validationPhoneSoft: {
    vi: 'Bạn kiểm tra số điện thoại lại nhé',
    en: 'This contact number looks unusual, but you can still submit your booking.',
  },

  /** Time-slot group label shown on weekdays (afternoon sessions only) */
  afternoon: {
    vi: 'Buổi Chiều',
    en: 'Afternoon',
  },

  /** Time-slot group label shown on Saturdays (morning sessions only) */
  morning: {
    vi: 'Buổi Sáng',
    en: 'Morning',
  },

  /** Warning banner shown when the selected date is a Saturday */
  saturdayNote: {
    vi: 'Lưu ý: Cuối tuần phòng khám chỉ làm việc buổi sáng',
    en: 'Note: On weekends, we only work in the morning',
  },
} as const;

export type Language = 'vi' | 'en';

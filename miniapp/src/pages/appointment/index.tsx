import { useState } from 'react';
import { Calendar, Clock, User, Phone, MapPin, FileText, HelpCircle, Globe } from 'lucide-react';
import { DayPicker } from 'react-day-picker';
import 'react-day-picker/dist/style.css';

type Language = 'vi' | 'en';

const translations = {
  vi: {
    title: 'Đặt Lịch Khám',
    languageLabel: 'Ngôn ngữ',
    selectDate: 'Chọn Ngày',
    selectTime: 'Chọn Giờ Khám',
    personalInfo: 'Thông Tin Cá Nhân',
    name: 'Họ và Tên',
    phone: 'Số Điện Thoại',
    address: 'Địa Chỉ',
    symptoms: 'Triệu Chứng',
    additionalHelp: 'Chúng tôi có thể giúp gì cho bạn?',
    submit: 'Đặt Lịch Hẹn',
    morning: 'Buổi Sáng',
    afternoon: 'Buổi Chiều',
    evening: 'Buổi Tối',
    saturdayNote: 'Lưu ý: Thứ Bảy phòng khám chỉ làm việc buổi sáng (9:00 AM - 12:00 PM)',
  },
  en: {
    title: 'Book Appointment',
    languageLabel: 'Language',
    selectDate: 'Select Date',
    selectTime: 'Select Time Slot',
    personalInfo: 'Personal Information',
    name: 'Full Name',
    phone: 'Contact Number',
    address: 'Address',
    symptoms: 'Symptoms',
    additionalHelp: 'How can we help you?',
    submit: 'Book Appointment',
    morning: 'Morning',
    afternoon: 'Afternoon',
    evening: 'Evening',
    saturdayNote: 'Note: On Saturdays, we only work in the morning (9:00 AM - 12:00 PM)',
  },
};

const timeSlots = {
  morning: ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30'],
  afternoon: ['16:30', '17:00', '17:30', '18:00', '18:30', '19:00',],
};

function AppointmentPage() {
  const [language, setLanguage] = useState<Language>('vi');
  const [selectedDate, setSelectedDate] = useState<Date>();
  const [selectedTime, setSelectedTime] = useState<string>('');
  const [formData, setFormData] = useState({
    name: '',
    phone: '',
    address: '',
    symptoms: '',
    additionalHelp: '',
  });

  const t = translations[language];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    console.log({
      date: selectedDate,
      time: selectedTime,
      ...formData,
    });
    alert(`Appointment booked for ${selectedDate?.toLocaleDateString()} at ${selectedTime}`);
  };

  // Check if selected date is Saturday
  const isSaturday = selectedDate?.getDay() === 6;

  // Get available time slots based on the day
  const availableTimeSlots = isSaturday ? timeSlots.morning : timeSlots.afternoon;
  const timeSlotLabel = isSaturday ? t.morning : t.afternoon;

  // Disable Sundays completely, allow Monday-Friday and Saturday
  const disabledDays = [
    { before: new Date() },
    { dayOfWeek: [0] } // Sunday
  ];

  return (
    // Original: <div className="min-h-screen max-w-md mx-auto bg-white">
    <div className="bg-white">
      {/* Header */}
      {/* Original: className="bg-gradient-to-r from-blue-600 to-blue-700 text-white p-6 pb-8" */}
      <div className="bg-gradient-to-r from-primary to-primary-gradient text-white p-6 pb-8">
        <h1 className="text-2xl mb-4">{t.title}</h1>

        {/* Language Selector */}
        <div className="bg-white/10 backdrop-blur-sm rounded-lg p-3">
          <div className="flex items-center gap-2 mb-2">
            <Globe className="w-4 h-4" />
            <span className="text-sm">{t.languageLabel}</span>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setLanguage('vi')}
              // Original: 'bg-white text-blue-600' : 'bg-white/20 hover:bg-white/30'
              className={`flex-1 py-2 px-3 rounded-md text-sm transition ${
                language === 'vi'
                  ? 'bg-white text-primary'
                  : 'bg-white/20 hover:bg-white/30'
              }`}
            >
              Tiếng Việt
            </button>
            <button
              onClick={() => setLanguage('en')}
              // Original: 'bg-white text-blue-600' : 'bg-white/20 hover:bg-white/30'
              className={`flex-1 py-2 px-3 rounded-md text-sm transition ${
                language === 'en'
                  ? 'bg-white text-primary'
                  : 'bg-white/20 hover:bg-white/30'
              }`}
            >
              English
            </button>
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="p-6 space-y-6">
        {/* Date Selection */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            {/* Original: text-blue-600 */}
            <Calendar className="w-5 h-5 text-primary" />
            <h2 className="font-medium">{t.selectDate}</h2>
          </div>
          <div className="border rounded-lg p-3 bg-gray-50">
            <DayPicker
              mode="single"
              selected={selectedDate}
              onSelect={setSelectedDate}
              disabled={disabledDays}
              className="mx-auto"
            />
          </div>
        </div>

        {/* Time Slot Selection */}
        {selectedDate && (
          <div>
            <div className="flex items-center gap-2 mb-3">
              {/* Original: text-blue-600 */}
              <Clock className="w-5 h-5 text-primary" />
              <h2 className="font-medium">{t.selectTime}</h2>
            </div>

            {/* Saturday Special Note */}
            {isSaturday && (
              <div className="mb-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <p className="text-sm text-amber-800">{t.saturdayNote}</p>
              </div>
            )}

            {/* Time Slots */}
            <div>
              <div className="text-sm text-gray-600 mb-2">{timeSlotLabel}</div>
              <div className="grid grid-cols-3 gap-2">
                {availableTimeSlots.map((time) => (
                  <button
                    key={time}
                    type="button"
                    onClick={() => setSelectedTime(time)}
                    // Original: 'bg-blue-600 text-white border-blue-600' : 'bg-white hover:bg-gray-50 border-gray-200'
                    className={`py-2 px-3 rounded-lg border text-sm transition ${
                      selectedTime === time
                        ? 'bg-primary text-white border-primary'
                        : 'bg-white hover:bg-gray-50 border-gray-200'
                    }`}
                  >
                    {time}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Personal Information Form */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            {/* Original: text-blue-600 */}
            <User className="w-5 h-5 text-primary" />
            <h2 className="font-medium">{t.personalInfo}</h2>
          </div>

          <div className="space-y-4">
            {/* Name */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <User className="w-4 h-4" />
                  {t.name}
                </div>
              </label>
              <input
                type="text"
                required
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                // Original: focus:ring-blue-500
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t.name}
              />
            </div>

            {/* Phone */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <Phone className="w-4 h-4" />
                  {t.phone}
                </div>
              </label>
              <input
                type="tel"
                required
                value={formData.phone}
                onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                // Original: focus:ring-blue-500
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t.phone}
              />
            </div>

            {/* Address */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <MapPin className="w-4 h-4" />
                  {t.address}
                </div>
              </label>
              <input
                type="text"
                required
                value={formData.address}
                onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                // Original: focus:ring-blue-500
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t.address}
              />
            </div>

            {/* Symptoms */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <FileText className="w-4 h-4" />
                  {t.symptoms}
                </div>
              </label>
              <textarea
                required
                value={formData.symptoms}
                onChange={(e) => setFormData({ ...formData, symptoms: e.target.value })}
                // Original: focus:ring-blue-500
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus min-h-[80px]"
                placeholder={t.symptoms}
              />
            </div>

            {/* Additional Help */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <HelpCircle className="w-4 h-4" />
                  {t.additionalHelp}
                </div>
              </label>
              <textarea
                value={formData.additionalHelp}
                onChange={(e) => setFormData({ ...formData, additionalHelp: e.target.value })}
                // Original: focus:ring-blue-500
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus min-h-[80px]"
                placeholder={t.additionalHelp}
              />
            </div>
          </div>
        </div>

        {/* Submit Button */}
        {/* Original: className="w-full bg-blue-600 text-white py-3.5 rounded-lg hover:bg-blue-700 transition disabled:bg-gray-300 disabled:cursor-not-allowed" */}
        <button
          type="submit"
          disabled={!selectedDate || !selectedTime}
          className="w-full bg-primary text-white py-3.5 rounded-lg hover:bg-primary-gradient transition disabled:bg-gray-300 disabled:cursor-not-allowed"
        >
          {t.submit}
        </button>
      </form>
    </div>
  );
}

export default AppointmentPage;

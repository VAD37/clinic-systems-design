import { useState } from 'react';
import { useAtomValue } from 'jotai';
import { Calendar, Clock, User, Phone, MapPin, FileText, MessageSquareText, ClipboardList } from 'lucide-react';
import { DayPicker } from 'react-day-picker';
import 'react-day-picker/dist/style.css';
import { closeApp } from 'zmp-sdk';
import { TRANSLATIONS, type Language } from '@/text';
import { submitAppointment } from '@/utils/api';
import { ConfirmationDialog, type DialogState } from '@/components/confirmation-dialog';
import { clinicConfigState } from '@/state';
import { getSlotsForDate, getHoursForDate, getOverrideNote, buildClosedMatcher } from '@/utils/schedule';


function AppointmentPage() {
  const config = useAtomValue(clinicConfigState);
  const [language, setLanguage] = useState<Language>('vi');
  const [selectedDate, setSelectedDate] = useState<Date>();
  const [selectedTime, setSelectedTime] = useState<string>('');
  const [dialogState, setDialogState] = useState<DialogState>('hidden');
  const [formData, setFormData] = useState({
    name: '',
    phone: '',        // optional
    address: '',      // optional
    symptoms: '',
    additionalHelp: '', // optional
  });

  const t = (key: keyof typeof TRANSLATIONS) => TRANSLATIONS[key][language];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDate || !selectedTime) return;

    setDialogState('pending');

    await submitAppointment({
      name: formData.name,
      symptoms: formData.symptoms,
      date: selectedDate.toISOString().split('T')[0],
      time: selectedTime,
      phone: formData.phone || undefined,
      address: formData.address || undefined,
      additionalHelp: formData.additionalHelp || undefined,
    });

    setDialogState('success');
  };

  const handleDialogClose = (succeeded: boolean) => {
    if (succeeded) {
      // Appointment confirmed — exit the miniapp
      closeApp({});
    } else {
      // Something went wrong — just close the dialog so user can retry
      setDialogState('hidden');
    }
  };

  // Time slots and hours derived from server config (or defaults)
  const availableTimeSlots = selectedDate ? getSlotsForDate(selectedDate, config) : [];
  const todayHours = selectedDate ? getHoursForDate(selectedDate, config) : null;
  const overrideNote = selectedDate ? getOverrideNote(selectedDate, config) : undefined;

  // Selectable date range: today → +2 months, minus fully-closed dates
  const maxDate = new Date();
  maxDate.setMonth(maxDate.getMonth() + 2);
  const disabledDays = [
    { before: new Date() },
    { after: maxDate },
    buildClosedMatcher(config),
  ];

  return (
    <div className="bg-white">
      <ConfirmationDialog state={dialogState} onClose={handleDialogClose} />
      <form onSubmit={handleSubmit} className="p-6 space-y-6">
        {/* Date Selection — language toggle lives here, right side */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              {/* Original: text-blue-600 */}
              <Calendar className="w-5 h-5 text-primary" />
              <h2 className="font-medium">{t('selectDate')}</h2>
            </div>

            {/* Language toggle — sits alongside the date heading */}
            <div className="flex border border-gray-200 rounded-md text-xs">
              <button
                type="button"
                onClick={() => setLanguage('vi')}
                className={`py-1 px-2.5 rounded-md transition ${
                  language === 'vi'
                    ? 'bg-primary text-white'
                    : 'hover:bg-gray-100 text-gray-600'
                }`}
              >
                VI
              </button>
              <button
                type="button"
                onClick={() => setLanguage('en')}
                className={`py-1 px-2.5 rounded-md transition ${
                  language === 'en'
                    ? 'bg-primary text-white'
                    : 'hover:bg-gray-100 text-gray-600'
                }`}
              >
                EN
              </button>
            </div>
          </div>
          <div className="border rounded-lg p-3 bg-gray-50">
            <DayPicker
              mode="single"
              selected={selectedDate}
              onSelect={(date) => { setSelectedDate(date); setSelectedTime(''); }}
              disabled={disabledDays}
              className="mx-auto"
            />
          </div>
        </div>

        {/* Time Slot Selection */}
        {selectedDate && availableTimeSlots.length > 0 && (
          <div>
            <div className="flex items-center gap-2 mb-3">
              <Clock className="w-5 h-5 text-primary" />
              <h2 className="font-medium">{t('selectTime')}</h2>
            </div>

            {/* Override note — e.g. "Nghỉ lễ 30/4" or "Thay đổi giờ" from server */}
            {overrideNote && (
              <div className="mb-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <p className="text-sm text-amber-800">{overrideNote}</p>
              </div>
            )}

            {/* Time Slots */}
            <div>
              {todayHours && (
                <div className="text-sm text-gray-600 mb-2">{todayHours.open} – {todayHours.close}</div>
              )}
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

        {/* Patient Information Form */}
        {/* Original: section icon was <User>, same as name field — changed to ClipboardList */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            {/* Original: text-blue-600 */}
            <ClipboardList className="w-5 h-5 text-primary" />
              <h2 className="font-medium">{t('patientInfo')}</h2>
          </div>

          <div className="space-y-4">
            {/* Name */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <User className="w-4 h-4" />
                  {t('name')}
                </div>
              </label>
              <input
                type="text"
                required
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                onInvalid={(e) => (e.target as HTMLInputElement).setCustomValidity(t('validationRequired'))}
                onInput={(e) => (e.target as HTMLInputElement).setCustomValidity('')}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t('name')}
              />
            </div>

            {/* Phone — optional */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <Phone className="w-4 h-4" />
                  {t('phone')}
                </div>
              </label>
              <input
                type="tel"
                value={formData.phone}
                onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t('phone')}
              />
            </div>

            {/* Address — optional */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <MapPin className="w-4 h-4" />
                  {t('address')}
                </div>
              </label>
              <input
                type="text"
                value={formData.address}
                onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus"
                placeholder={t('address')}
              />
            </div>

            {/* Symptoms — required: reason for visit */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <FileText className="w-4 h-4" />
                  {t('symptoms')}
                </div>
              </label>
              <textarea
                required
                value={formData.symptoms}
                onChange={(e) => setFormData({ ...formData, symptoms: e.target.value })}
                onInvalid={(e) => (e.target as HTMLTextAreaElement).setCustomValidity(t('validationRequiredTextarea'))}
                onInput={(e) => (e.target as HTMLTextAreaElement).setCustomValidity('')}
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus min-h-[80px]"
                placeholder={t('symptoms')}
              />
            </div>

            {/* Additional Help */}
            <div>
              <label className="block text-sm text-gray-700 mb-1.5">
                <div className="flex items-center gap-2">
                  <MessageSquareText className="w-4 h-4" />
                  {t('additionalHelp')}
                </div>
              </label>
              <textarea
                value={formData.additionalHelp}
                onChange={(e) => setFormData({ ...formData, additionalHelp: e.target.value })}
                // Original: focus:ring-blue-500
                className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-focus min-h-[80px]"
                placeholder={t('additionalHelpPlaceholder')}
              />
            </div>
          </div>
        </div>

        {/* Submit Button */}
        {/* Original: className="w-full bg-blue-600 text-white py-3.5 rounded-lg hover:bg-blue-700 transition disabled:bg-gray-300 disabled:cursor-not-allowed" */}
        <button
          type="submit"
          disabled={!selectedDate || !selectedTime }
          className="w-full bg-primary text-white py-3.5 rounded-lg hover:bg-primary-gradient transition disabled:bg-gray-300 disabled:cursor-not-allowed"
        >
          {t('submit')}
        </button>
      </form>
    </div>
  );
}

export default AppointmentPage;

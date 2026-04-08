import { useState } from 'react';
import { AppointmentBooking } from './components/AppointmentBooking';

export default function App() {
  return (
    <div className="size-full bg-gray-50 overflow-auto">
      <AppointmentBooking />
    </div>
  );
}

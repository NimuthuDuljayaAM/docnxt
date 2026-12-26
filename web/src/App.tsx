import { useEffect, useState } from 'react';
import { api } from './lib/api';

type Doctor = {
  id: number;
  name: string;
  specialty: string;
  consultationFee: number;
  upcomingSessions: number;
};

export default function App() {
  const [doctors, setDoctors] = useState<Doctor[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ doctors: Doctor[] }>('/doctors')
      .then((data) => setDoctors(data.doctors))
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900">
      <header className="border-b bg-white">
        <div className="mx-auto flex max-w-5xl items-center gap-6 px-4 py-3">
          <span className="text-lg font-semibold">Docnxt</span>
          <nav className="flex gap-4 text-sm text-gray-600">
            <span>Doctors</span>
            <span>My appointments</span>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-6">
        <h1 className="mb-4 text-xl font-semibold">Find a doctor</h1>

        {error && <p className="text-red-600">{error}</p>}

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {doctors === null &&
            !error &&
            Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="h-36 animate-pulse rounded-lg bg-gray-200" />
            ))}

          {doctors?.map((d) => (
            <div key={d.id} className="rounded-lg border bg-white p-4">
              <div className="flex items-center gap-3">
                <div className="h-11 w-11 rounded-full bg-gray-200" />
                <div>
                  <div className="font-medium">{d.name}</div>
                  <div className="text-sm text-gray-600">{d.specialty}</div>
                  <div className="text-sm text-gray-600">
                    Rs. {d.consultationFee.toLocaleString('en-LK')}
                  </div>
                </div>
              </div>
              <div className="mt-3 text-sm text-gray-600">
                {d.upcomingSessions} {d.upcomingSessions === 1 ? 'session' : 'sessions'}
              </div>
              <button className="mt-3 rounded-md border px-3 py-1.5 text-sm hover:bg-gray-100">
                View sessions
              </button>
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { activeAppointmentFilter, getNowServing, DOCTOR_EARLY_MINUTES } from '../lib/appointments.js';

const router = Router();

const idSchema = z.coerce.number().int().positive();

const listQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  specialtyId: z.coerce.number().int().positive().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

// A function, so "now" is calculated on every request
function doctorSelect() {
  return {
    id: true,
    specialtyId: true,
    consultationFee: true,
    qualifications: true,
    specialNote: true,
    user: { select: { name: true } },
    specialty: { select: { name: true } },
    _count: {
      select: {
        sessions: { where: { status: 'OPEN' as const, startsAt: { gt: new Date() } } },
      },
    },
  };
}

function toDto(d: {
  id: number;
  specialtyId: number;
  consultationFee: { toNumber(): number };
  qualifications: string | null;
  specialNote: string | null;
  user: { name: string };
  specialty: { name: string };
  _count: { sessions: number };
}) {
  return {
    id: d.id,
    name: d.user.name,
    specialtyId: d.specialtyId,
    specialty: d.specialty.name,
    consultationFee: d.consultationFee.toNumber(),
    qualifications: d.qualifications,
    specialNote: d.specialNote,
    upcomingSessions: d._count.sessions,
  };
}

router.get('/specialties', async (req, res) => {
  const specialties = await prisma.specialty.findMany({
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  res.json({ specialties });
});

router.get('/doctors', async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query' });
    return;
  }

  const { search, specialtyId, page, limit } = parsed.data;

  const where = {
    isActive: true,
    user: {
      isActive: true,
      ...(search ? { name: { contains: search, mode: 'insensitive' as const } } : {}),
    },
    ...(specialtyId ? { specialtyId } : {}),
  };

  const [total, doctors] = await Promise.all([
    prisma.doctor.count({ where }),
    prisma.doctor.findMany({
      where,
      select: doctorSelect(),
      orderBy: { user: { name: 'asc' } },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);

  res.json({ doctors: doctors.map(toDto), page, limit, total });
});

router.get('/doctors/:id', async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid doctor id' });
    return;
  }

  const doctor = await prisma.doctor.findFirst({
    where: { id: id.data, isActive: true, user: { isActive: true } },
    select: doctorSelect(),
  });

  if (!doctor) {
    res.status(404).json({ error: 'Doctor not found' });
    return;
  }

  res.json({ doctor: toDto(doctor) });
});

router.get('/doctors/:id/sessions', async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid doctor id' });
    return;
  }

  const doctor = await prisma.doctor.findFirst({
    where: { id: id.data, isActive: true, user: { isActive: true } },
    select: { id: true },
  });
  if (!doctor) {
    res.status(404).json({ error: 'Doctor not found' });
    return;
  }

  const now = new Date();
  const sessions = await prisma.session.findMany({
    where: { doctorId: doctor.id, status: 'OPEN', startsAt: { gt: now } },
    orderBy: { startsAt: 'asc' },
    take: 30,
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      maxPatients: true,
      minutesPerPatient: true,
      _count: { select: { appointments: { where: activeAppointmentFilter(now) } } },
    },
  });

  res.json({
    sessions: sessions.map((s) => ({
      id: s.id,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      maxPatients: s.maxPatients,
      minutesPerPatient: s.minutesPerPatient,
      activeAppointments: s._count.appointments,
      placesAvailable: Math.max(0, s.maxPatients - s._count.appointments),
    })),
  });
});

router.get('/sessions/:id/now-serving', async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid session id' });
    return;
  }

  const session = await prisma.session.findUnique({
    where: { id: id.data },
    select: { id: true, status: true, startsAt: true },
  });
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const live =
    session.status === 'OPEN' &&
    session.startsAt.getTime() <= Date.now() + DOCTOR_EARLY_MINUTES * 60_000;
  const nowServing = live ? await getNowServing(session.id) : null;

  res.json({ sessionId: session.id, status: session.status, live, nowServing });
});

export default router;
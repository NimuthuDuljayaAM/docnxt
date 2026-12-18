import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';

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

export default router;
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';

const router = Router();

const idSchema = z.coerce.number().int().positive();

const createDoctorSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  phone: z.string().trim().min(7).max(20).optional(),
  password: z
    .string()
    .min(8)
    .max(72)
    .regex(/[A-Za-z]/, 'Password must contain a letter')
    .regex(/\d/, 'Password must contain a number'),
  specialtyId: z.number().int().positive(),
  consultationFee: z.number().nonnegative().max(1_000_000),
  qualifications: z.string().trim().max(200).optional(),
  specialNote: z.string().trim().max(500).optional(),
});

const updateDoctorSchema = z
  .object({
    specialtyId: z.number().int().positive().optional(),
    consultationFee: z.number().nonnegative().max(1_000_000).optional(),
    qualifications: z.string().trim().max(200).nullable().optional(),
    specialNote: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Nothing to update' });

router.post('/doctors', async (req, res) => {
  const parsed = createDoctorSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid input',
      details: z.flattenError(parsed.error).fieldErrors,
    });
    return;
  }

  const { name, email, phone, password, specialtyId, consultationFee, qualifications, specialNote } =
    parsed.data;

  const specialty = await prisma.specialty.findUnique({ where: { id: specialtyId } });
  if (!specialty) {
    res.status(400).json({ error: 'Unknown specialty' });
    return;
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    res.status(409).json({ error: 'This email is already registered' });
    return;
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const doctor = await prisma.doctor.create({
    data: {
      consultationFee,
      qualifications,
      specialNote,
      specialty: { connect: { id: specialtyId } },
      user: { create: { name, email, phone, passwordHash, role: 'DOCTOR' } },
    },
    select: {
      id: true,
      consultationFee: true,
      qualifications: true,
      specialNote: true,
      user: { select: { name: true, email: true } },
      specialty: { select: { name: true } },
    },
  });

  await prisma.auditLog.create({
    data: { userId: req.user!.id, action: 'CREATE_DOCTOR', entity: 'Doctor', entityId: doctor.id },
  });

  res.status(201).json({
    doctor: {
      id: doctor.id,
      name: doctor.user.name,
      email: doctor.user.email,
      specialty: doctor.specialty.name,
      consultationFee: doctor.consultationFee.toNumber(),
      qualifications: doctor.qualifications,
      specialNote: doctor.specialNote,
    },
  });
});

router.patch('/doctors/:id', async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) {
    res.status(400).json({ error: 'Invalid doctor id' });
    return;
  }

  const parsed = updateDoctorSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid input',
      details: z.flattenError(parsed.error).fieldErrors,
    });
    return;
  }

  const existing = await prisma.doctor.findUnique({ where: { id: id.data } });
  if (!existing) {
    res.status(404).json({ error: 'Doctor not found' });
    return;
  }

  const { specialtyId, consultationFee, qualifications, specialNote, isActive } = parsed.data;

  if (specialtyId) {
    const specialty = await prisma.specialty.findUnique({ where: { id: specialtyId } });
    if (!specialty) {
      res.status(400).json({ error: 'Unknown specialty' });
      return;
    }
  }

  const doctor = await prisma.doctor.update({
    where: { id: id.data },
    data: {
      consultationFee,
      qualifications,
      specialNote,
      isActive,
      specialty: specialtyId ? { connect: { id: specialtyId } } : undefined,
      // Deactivating a doctor also blocks their login
      user: isActive === undefined ? undefined : { update: { isActive } },
    },
    select: { id: true, isActive: true },
  });

  await prisma.auditLog.create({
    data: { userId: req.user!.id, action: 'UPDATE_DOCTOR', entity: 'Doctor', entityId: doctor.id },
  });

  res.json({ doctor });
});

export default router;
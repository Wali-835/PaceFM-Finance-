import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../db.js'
import { AUTH_COOKIE_MAX_AGE_MS, AUTH_COOKIE_NAME, hashPassword, signToken, verifyPassword } from '../auth.js'
import { requireAuth } from '../middleware/auth.js'
import { asyncHandler } from '../lib/asyncHandler.js'

export const authRouter = Router()

const credentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
})

const isProduction = process.env.NODE_ENV === 'production'

// The frontend proxies /api/* to this API via a same-origin Vercel rewrite
// (see vercel.json on the frontend project), so from the browser's
// perspective every request is same-site - Lax is sufficient everywhere and
// avoids the cross-site "SameSite=None" cookie being silently blocked by
// browsers that reject third-party cookies by default (e.g. Safari ITP).
// `secure` still needs to be false for local dev, which runs over plain
// HTTP.
const cookieOptions = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: isProduction,
  maxAge: AUTH_COOKIE_MAX_AGE_MS,
  path: '/',
}

authRouter.post(
  '/signup',
  asyncHandler(async (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' })
      return
    }
    const { email, password } = parsed.data

    const existing = await prisma.user.findUnique({ where: { email } })
    if (existing) {
      res.status(409).json({ error: 'An account with this email already exists' })
      return
    }

    const passwordHash = await hashPassword(password)

    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { email, passwordHash } })

      const pendingInvites = await tx.companyInvite.findMany({
        where: { email: { equals: email, mode: 'insensitive' } },
      })
      for (const invite of pendingInvites) {
        await tx.companyMember.create({
          data: { companyId: invite.companyId, userId: created.id, role: invite.role },
        })
        await tx.companyInvite.delete({ where: { id: invite.id } })
      }

      return created
    })

    const token = signToken(user.id)
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions)
    res.status(201).json({ id: user.id, email: user.email })
  }),
)

authRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' })
      return
    }
    const { email, password } = parsed.data

    const user = await prisma.user.findUnique({ where: { email } })
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      res.status(401).json({ error: 'Invalid email or password' })
      return
    }

    const token = signToken(user.id)
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions)
    res.json({ id: user.id, email: user.email })
  }),
)

authRouter.post('/logout', (_req, res) => {
  res.clearCookie(AUTH_COOKIE_NAME, { path: '/', sameSite: cookieOptions.sameSite, secure: cookieOptions.secure })
  res.status(204).end()
})

authRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await prisma.user.findUnique({ where: { id: req.userId! } })
    if (!user) {
      res.status(401).json({ error: 'Not authenticated' })
      return
    }
    res.json({ id: user.id, email: user.email })
  }),
)

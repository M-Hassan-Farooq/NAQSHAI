// Purged all hardcoded MOCK_INVENTORY.
// NAQSHAI AI chatbot pipeline now pulls live data exclusively from Supabase via /api/chat.
import { checkRateLimit, createRateLimitResponse } from '@/lib/rateLimiter';
import { POST as handleChat } from '../chat/route';

export const dynamic = 'force-dynamic';

export async function POST(req) {
  const rateLimitResult = checkRateLimit(req, {
    bucket: 'chat',
    maxRequests: 10,
    windowMs: 60 * 1000,
  });
  if (!rateLimitResult.allowed) {
    return createRateLimitResponse(rateLimitResult);
  }
  return handleChat(req);
}

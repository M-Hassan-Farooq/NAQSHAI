import { NextResponse } from 'next/server';
import { sendOtp } from '@/lib/phoneVerification.js';
import { checkRateLimit, createRateLimitResponse } from '@/lib/rateLimiter.js';

export async function POST(req) {
  try {
    // Anti-SMS Toll Fraud: 5 OTP dispatches per hour per client IP
    const rateLimitResult = checkRateLimit(req, {
      bucket: 'phone_otp_ip',
      maxRequests: 5,
      windowMs: 60 * 60 * 1000,
    });
    if (!rateLimitResult.allowed) {
      return createRateLimitResponse(rateLimitResult);
    }

    const body = await req.json().catch(() => ({}));
    const { phone } = body;

    if (!phone) {
      return NextResponse.json(
        { success: false, error: 'Mobile phone number is required.' },
        { status: 400 }
      );
    }

    const result = await sendOtp(phone);
    // Defense-in-depth: Ensure OTP code is never exposed in client HTTP responses
    delete result.demoOtp;
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to send OTP code.' },
      { status: 400 }
    );
  }
}

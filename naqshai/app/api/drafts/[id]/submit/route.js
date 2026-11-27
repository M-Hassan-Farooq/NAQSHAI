import { NextResponse } from 'next/server';
import { getUserFromRequest, getUserClient, getAdminClient } from '@/lib/authServer';
import { checkPolygonConflict } from '@/lib/polygonOverlap';
import { verifyAreaMatch } from '@/lib/areaCalculator';
import { verifyListingDocuments } from '@/lib/aiDocumentVerifier';
import { verifyVerificationToken } from '@/lib/phoneVerification';

export const dynamic = 'force-dynamic';

// POST /api/drafts/[id]/submit — move a listing into the "submitted" (awaiting
// verification) state. This is now the ONLY thing submission does:
//   * it does NOT create a public plot, and
//   * it does NOT populate published_plot_id.
// The canonical public plot is created later, only when an operator APPROVES the
// listing (see /api/drafts/[id]/approve). A rejected listing can be corrected and
// resubmitted, so submission is allowed from 'draft' OR 'rejected'.
//
// Validation still runs from persisted data (the DB is the source of truth, never
// the client payload), and the transition MUST verifiably persist — an error OR a
// zero-row update both mean it did not land, and in neither case do we report
// success, so a listing can never be shown as "submitted" while still editable.
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const { user, token, error: authError } = await getUserFromRequest(request);
    if (!user) {
      return NextResponse.json({ success: false, error: 'Unauthorized', detail: authError }, { status: 401 });
    }

    const db = getUserClient(token);

    // Read the draft server-side — we validate from persisted data, not client input.
    const { data: draft, error: fErr } = await db
      .from('listing_drafts')
      .select('*')
      .eq('id', id)
      .eq('user_id', user.id)
      .maybeSingle();

    if (fErr) {
      return NextResponse.json({ success: false, error: fErr.message }, { status: 500 });
    }
    if (!draft) {
      return NextResponse.json({ success: false, error: 'Draft not found' }, { status: 404 });
    }
    // Only an editable listing (a fresh draft or a rejected one being corrected) may
    // be submitted. 'submitted' and 'published' are terminal for the owner.
    if (draft.status !== 'draft' && draft.status !== 'rejected') {
      return NextResponse.json(
        { success: false, error: 'This listing has already been submitted and is awaiting verification.' },
        { status: 409 }
      );
    }

    const fd = draft.form_data || {};
    const seller = fd.sellerInfo || {};
    const plot = fd.plotDetails || {};

    // A submission must be complete, even though nothing is published yet.
    if (!seller.fullName || !seller.phoneNumber) {
      return NextResponse.json({ success: false, error: 'Seller full name and phone number are required.' }, { status: 400 });
    }
    // Server-side phone verification gate:
    // In production, strictly require a valid cryptographic HMAC token.
    // Never trust client-supplied boolean flags (e.g. seller.phoneVerified).
    if (process.env.NODE_ENV === 'production') {
      if (!seller.phoneVerificationToken) {
        return NextResponse.json(
          { success: false, error: 'Phone verification token is required. Please verify your phone number via OTP.' },
          { status: 400 }
        );
      }
      const isTokenValid = verifyVerificationToken(seller.phoneVerificationToken, seller.phoneNumber);
      if (!isTokenValid) {
        return NextResponse.json(
          { success: false, error: 'Phone verification token is invalid or expired. Please re-verify via OTP.' },
          { status: 400 }
        );
      }
    } else {
      // Development & test environments: allow local testing if phoneVerified flag is set,
      // but if a token is provided, enforce that it must be valid.
      if (seller.phoneVerificationToken) {
        const isTokenValid = verifyVerificationToken(seller.phoneVerificationToken, seller.phoneNumber);
        if (!isTokenValid && !seller.phoneVerified) {
          return NextResponse.json(
            { success: false, error: 'Phone verification token is invalid or expired.' },
            { status: 400 }
          );
        }
      } else if (!seller.phoneVerified) {
        return NextResponse.json(
          { success: false, error: 'Seller phone number must be verified before submission.' },
          { status: 400 }
        );
      }
    }

    // Storage path containment: prevent cross-tenant IDOR / document sniffing
    const uploaded = fd.uploadedFiles || {};
    const allowedPathPrefix = `${user.id}/${id}/`;
    for (const [key, val] of Object.entries(uploaded)) {
      if (!val) continue;
      const p = typeof val === 'string' ? val : val.path;
      if (p && (!p.startsWith(allowedPathPrefix) || p.includes('..') || p.includes('\\'))) {
        return NextResponse.json({
          success: false,
          error: `Security violation: Attached document "${key}" has an unauthorized storage path.`
        }, { status: 403 });
      }
    }

    if (!plot.city || !plot.society || !plot.plotNumber || !plot.pricePkr) {
      return NextResponse.json({ success: false, error: 'City, society, plot number and demand price are required.' }, { status: 400 });
    }

    // Boundary overlap check: prevent submitting a plot that overlaps with any existing plot
    const polygonCoordinates = fd.polygonCoordinates || [];
    if (Array.isArray(polygonCoordinates) && polygonCoordinates.length >= 3) {
      const { data: existingPlots } = await db
        .from('plots')
        .select('id, title, polygon_coordinates');

      const conflict = checkPolygonConflict(polygonCoordinates, existingPlots || [], draft.published_plot_id);
      if (conflict.hasConflict) {
        return NextResponse.json(
          {
            success: false,
            error: `Cannot submit listing: Plot boundary overlaps with existing registered plot "${conflict.conflictingPlot?.title || conflict.conflictingPlot?.id}". Overlapping plots are not allowed.`,
          },
          { status: 400 }
        );
      }

      // Geospatial Area Verification: drawn boundary must be within 90%–110% of claimed plot area
      const areaCheck = verifyAreaMatch(polygonCoordinates, plot.sizeDimensions || '10 Marla (35x70)', 0.90, 1.10);
      if (!areaCheck.isValid) {
        const rejectionReason = areaCheck.isOversized
          ? `Automatic Rejection: Drawn plot boundary area (${areaCheck.calculated.sqFt} sq ft) is ${areaCheck.percentage}% of claimed plot size (${areaCheck.claimed.sqFt} sq ft), which exceeds the 110% maximum allowable limit (${areaCheck.maxAllowedSqFt} sq ft). Potential land encroachment or boundary inflation detected.`
          : `Automatic Rejection: Drawn plot boundary area (${areaCheck.calculated.sqFt} sq ft) covers only ${areaCheck.percentage}% of claimed plot size (${areaCheck.claimed.sqFt} sq ft). In NAQSHAI, mapped plot boundaries must cover at least 90% (${areaCheck.minRequiredSqFt} sq ft) of claimed land area.`;

        // Automatically mark draft as rejected in database with clear audit reasoning
        await db
          .from('listing_drafts')
          .update({
            status: 'rejected',
            rejection_reason: rejectionReason,
          })
          .eq('id', id)
          .eq('user_id', user.id);

        return NextResponse.json(
          {
            success: false,
            status: 'rejected',
            error: rejectionReason,
          },
          { status: 400 }
        );
      }
    }

    // Flip draft/rejected -> submitted. published_plot_id stays NULL (no public plot
    // exists yet) and any prior rejection note is cleared for this fresh review cycle.
    // Guarded to the editable states so a concurrent submit/approve can't be clobbered,
    // and verified (error OR zero rows updated both mean the transition did not persist).
    const { data: updated, error: uErr } = await db
      .from('listing_drafts')
      .update({ status: 'submitted', published_plot_id: null, rejection_reason: null })
      .eq('id', id)
      .eq('user_id', user.id)
      .in('status', ['draft', 'rejected'])
      .select('id, status')
      .maybeSingle();

    if (uErr || !updated) {
      return NextResponse.json(
        {
          success: false,
          error: uErr
            ? `Could not submit your listing: ${uErr.message}`
            : 'Could not submit your listing right now. It is still saved and editable — please try again.',
        },
        { status: 500 }
      );
    }

    // Best-effort asynchronous AI document verification with 5-minute quota throttling
    (async () => {
      try {
        const lastAuditTime = fd.ai_verified_at ? new Date(fd.ai_verified_at).getTime() : 0;
        const auditAgeMs = Date.now() - lastAuditTime;
        // If audited within the last 5 minutes, reuse the existing report to preserve Gemini API quota
        if (fd.ai_verification_report && auditAgeMs < 5 * 60 * 1000) {
          return;
        }

        const dbAdmin = getAdminClient();
        const aiVerification = await verifyListingDocuments({ formData: fd, dbAdmin });
        const now = new Date().toISOString();
        await dbAdmin
          .from('listing_drafts')
          .update({
            form_data: {
              ...fd,
              ai_verification_report: aiVerification,
              ai_verified_at: now,
              aiVerification,
            },
            updated_at: now,
          })
          .eq('id', id);
      } catch (bgErr) {
        console.warn('[drafts/submit] Background AI document verification error:', bgErr?.message || bgErr);
      }
    })();

    return NextResponse.json({ success: true, status: updated.status }, { status: 200 });
  } catch (err) {
    return NextResponse.json({ success: false, error: err?.message || 'Internal Server Error' }, { status: 500 });
  }
}

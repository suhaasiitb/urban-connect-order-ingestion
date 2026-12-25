import React, { useEffect, useMemo, useState } from 'react';
import {
  AUDIT_REMARK_RETENTION_DAYS,
  type AuditRemarkCategory,
  type PlanVsActualAuditRemark,
  type RiderSlotAdherence,
  formatAuditSlotLabel,
  getAuditRemarkKey,
  getAuditRemarkOptions,
  getAuditRemarkRetentionCutoffDate,
  savePlanVsActualAuditRemarksBatch,
} from '../services/planVsActualAuditService';

interface AuditCategoryRemarksModalProps {
  isOpen: boolean;
  onClose: () => void;
  category: AuditRemarkCategory | null;
  storeId: string;
  warehouseId: string;
  storeName?: string;
  auditDate: string;
  formattedDate: string;
  timeZone?: string;
  riders: RiderSlotAdherence[];
  existingRemarks: Map<string, PlanVsActualAuditRemark>;
  currentUserName?: string;
  onSaved: (updatedMap: Map<string, PlanVsActualAuditRemark>) => void;
  onDownloadReport?: (
    category: AuditRemarkCategory,
    remarksOverride?: Map<string, PlanVsActualAuditRemark>
  ) => Promise<void>;
  downloadingReport?: boolean;
}

const CATEGORY_META: Record<
  AuditRemarkCategory,
  { title: string; badge: string; badgeClass: string; subtitle: string }
> = {
  NO_SHOW: {
    title: 'No-Shows (False Present)',
    badge: '🔴 No-Show',
    badgeClass: 'badge-danger',
    subtitle: 'Riders marked Present in attendance with 0 orders delivered',
  },
  LATE_ARRIVAL: {
    title: 'Late Arrivals (Missed Slots)',
    badge: '🟡 Late Arrival',
    badgeClass: 'badge-warning',
    subtitle: 'Riders marked Present who missed initial scheduled slots',
  },
  UNPLANNED_TURNUP: {
    title: 'Unplanned Turn-Up',
    badge: '🟣 Unplanned',
    badgeClass: 'badge-info',
    subtitle: 'Riders marked Absent/Unmarked who delivered orders',
  },
};

export const AuditCategoryRemarksModal: React.FC<AuditCategoryRemarksModalProps> = ({
  isOpen,
  onClose,
  category,
  storeId,
  warehouseId,
  storeName,
  auditDate,
  formattedDate,
  timeZone = 'Asia/Kolkata',
  riders,
  existingRemarks,
  currentUserName = 'Admin',
  onSaved,
  onDownloadReport,
  downloadingReport = false,
}) => {
  const [draftReasons, setDraftReasons] = useState<Map<string, string>>(new Map());
  const [searchQuery, setSearchQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const cutoffDate = useMemo(
    () => getAuditRemarkRetentionCutoffDate(timeZone),
    [timeZone]
  );
  const isWithinRetention = auditDate >= cutoffDate;

  const categoryRiders = useMemo(() => {
    if (!category) return [];
    return riders.filter((r) => r.adherenceCategory === category);
  }, [riders, category]);

  useEffect(() => {
    if (!isOpen || !category) return;
    const initial = new Map<string, string>();
    for (const r of categoryRiders) {
      const existing = existingRemarks.get(getAuditRemarkKey(category, r.normalizedName));
      initial.set(r.normalizedName, existing?.remarkReason || '');
    }
    setDraftReasons(initial);
    setSearchQuery('');
    setErrorMsg(null);
    setSuccessMsg(null);
  }, [isOpen, category, categoryRiders, existingRemarks]);

  const displayedRiders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return categoryRiders;
    return categoryRiders.filter(
      (r) =>
        r.riderName.toLowerCase().includes(q) ||
        (r.phone && r.phone.toLowerCase().includes(q)) ||
        r.shiftType.toLowerCase().includes(q)
    );
  }, [categoryRiders, searchQuery]);

  if (!isOpen || !category) return null;

  const meta = CATEGORY_META[category];
  const remarkOptions = getAuditRemarkOptions(category);

  const handleReasonChange = (normalizedName: string, value: string) => {
    setDraftReasons((prev) => {
      const next = new Map(prev);
      next.set(normalizedName, value);
      return next;
    });
    setSuccessMsg(null);
    setErrorMsg(null);
  };

  const loggedCount = Array.from(draftReasons.values()).filter((v) => v.trim() !== '').length;

  const handleDownloadClick = () => {
    if (!onDownloadReport || !category) return;
    const overrideMap = new Map(existingRemarks);
    const nowIso = new Date().toISOString();
    for (const r of categoryRiders) {
      const key = getAuditRemarkKey(category, r.normalizedName);
      const reason = (draftReasons.get(r.normalizedName) || '').trim();
      if (reason) {
        overrideMap.set(key, {
          storeId,
          warehouseId: warehouseId.toUpperCase(),
          auditDate,
          normalizedName: r.normalizedName,
          riderName: r.riderName,
          category,
          remarkReason: reason,
          updatedBy: currentUserName,
          updatedAt: nowIso,
        });
      } else {
        overrideMap.delete(key);
      }
    }
    void onDownloadReport(category, overrideMap);
  };

  const handleSave = async () => {
    if (!isWithinRetention) {
      setErrorMsg(
        `Remarks can only be logged for the last ${AUDIT_REMARK_RETENTION_DAYS} days (since ${cutoffDate}).`
      );
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const entries = categoryRiders.map((r) => ({
      riderName: r.riderName,
      normalizedName: r.normalizedName,
      remarkReason: draftReasons.get(r.normalizedName) || '',
    }));

    const res = await savePlanVsActualAuditRemarksBatch({
      storeId,
      warehouseId,
      auditDate,
      category,
      entries,
      updatedBy: currentUserName,
      timeZone,
    });

    setSaving(false);

    if (!res.ok) {
      setErrorMsg(res.error || 'Failed to save remarks.');
      return;
    }

    const updatedMap = new Map(existingRemarks);
    const nowIso = new Date().toISOString();
    for (const r of categoryRiders) {
      const key = getAuditRemarkKey(category, r.normalizedName);
      const reason = (draftReasons.get(r.normalizedName) || '').trim();
      if (reason) {
        updatedMap.set(key, {
          storeId,
          warehouseId: warehouseId.toUpperCase(),
          auditDate,
          normalizedName: r.normalizedName,
          riderName: r.riderName,
          category,
          remarkReason: reason,
          updatedBy: currentUserName,
          updatedAt: nowIso,
        });
      } else {
        updatedMap.delete(key);
      }
    }

    onSaved(updatedMap);
    setSuccessMsg(`Saved remarks for ${res.savedCount} rider${res.savedCount === 1 ? '' : 's'}.`);
    setTimeout(() => {
      onClose();
    }, 600);
  };

  return (
    <div className="modal-backdrop" onClick={() => !saving && onClose()}>
      <div
        className="modal-card modal-xl audit-remarks-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="audit-category-remarks-title"
      >
        <div className="modal-header">
          <div>
            <div className="flex-row items-center gap-xs flex-wrap">
              <h3 id="audit-category-remarks-title" className="modal-title m-0">
                {meta.title}
              </h3>
              <span className={`badge ${meta.badgeClass}`} style={{ fontSize: '0.72rem' }}>
                {categoryRiders.length} Riders
              </span>
              <span className="badge badge-secondary" style={{ fontSize: '0.72rem' }}>
                {loggedCount}/{categoryRiders.length} Logged
              </span>
            </div>
            <p className="modal-subtitle">
              {warehouseId}
              {storeName ? ` — ${storeName}` : ''} • <strong>{formattedDate}</strong> • {meta.subtitle} (30-day retention)
            </p>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <div className="modal-body p-md">
          {!isWithinRetention && (
            <div className="alert alert-warning py-xs mb-sm">
              Audit remarks are retained only for the last {AUDIT_REMARK_RETENTION_DAYS} days (from{' '}
              <strong>{cutoffDate}</strong> onwards). Saving is disabled for older dates.
            </div>
          )}

          {categoryRiders.length > 0 && (
            <div className="audit-remarks-toolbar mb-sm">
              <input
                type="text"
                className="attendance-search-input"
                placeholder="Search rider name, phone, or shift..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
          )}

          {categoryRiders.length === 0 ? (
            <div className="table-empty-cell text-center py-lg">
              No riders under {meta.title} for {formattedDate}.
            </div>
          ) : (
            <div className="audit-remarks-table-wrap">
              <table className="perf-pivot-table audit-remarks-table">
                <thead>
                  <tr className="tier1-header-row modern-summary-header">
                    <th className="text-left" style={{ minWidth: '175px' }}>Rider Info</th>
                    <th className="text-center" style={{ minWidth: '130px' }}>Assigned Shift</th>
                    <th className="text-center" style={{ minWidth: '95px' }}>Attendance</th>
                    <th className="text-center" style={{ minWidth: '115px' }}>Active Window &amp; Orders</th>
                    <th className="text-center" style={{ minWidth: '135px' }}>Missed Slots</th>
                    <th className="text-left" style={{ minWidth: '240px' }}>Remark Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedRiders.map((row) => {
                    const currentReason = draftReasons.get(row.normalizedName) || '';
                    const savedObj = existingRemarks.get(
                      getAuditRemarkKey(category, row.normalizedName)
                    );
                    return (
                      <tr key={row.normalizedName} className="perf-data-row">
                        <td className="text-left">
                          <div className="rider-info-stacked">
                            <strong className="rider-name-text">{row.riderName}</strong>
                            <div className="flex-row items-center gap-xs flex-wrap">
                              {row.onboardedBy && (
                                <span className="rider-onboarded-tag">👤 {row.onboardedBy}</span>
                              )}
                              {row.phone ? (
                                <span className="rider-phone-sub">{row.phone}</span>
                              ) : (
                                <span className="rider-phone-none">No phone</span>
                              )}
                            </div>
                          </div>
                        </td>

                        <td className="text-center">
                          <div className="flex-col items-center justify-center gap-xs">
                            <span
                              className={`badge-shift ${
                                row.shiftType === 'UNASSIGNED'
                                  ? 'badge-shift-unassigned'
                                  : row.shiftType === 'Split Shift'
                                  ? 'badge-split'
                                  : row.shiftType === '2nd Shift'
                                  ? 'badge-second'
                                  : 'badge-morning'
                              }`}
                            >
                              {row.shiftType === 'UNASSIGNED'
                                ? 'Unassigned'
                                : row.shiftType.replace(' Shift', '')}
                            </span>
                            <span className="shift-timings-caption muted">
                              {row.shiftTimingsLabel ||
                                (row.scheduledSlots.length > 0
                                  ? `${formatAuditSlotLabel(row.scheduledStartHour)} – ${formatAuditSlotLabel(row.scheduledEndHour)}`
                                  : 'No shift assigned')}
                            </span>
                          </div>
                        </td>

                        <td className="text-center">
                          {row.isPresentMarked ? (
                            <span className="badge-active-yes">✓ Present</span>
                          ) : row.attendanceStatus === 'absent' ? (
                            <span className="badge-active-no">✕ Absent</span>
                          ) : (
                            <span className="badge-shift badge-shift-unassigned">Unmarked</span>
                          )}
                        </td>

                        <td className="text-center">
                          {row.firstOrderHour !== null && row.lastOrderHour !== null ? (
                            <div className="flex-col items-center justify-center">
                              <strong className="text-xs">
                                {formatAuditSlotLabel(row.firstOrderHour)} →{' '}
                                {formatAuditSlotLabel(row.lastOrderHour)}
                              </strong>
                              <span className="text-xs text-muted">
                                {row.totalOrders} ord ({row.totalHoursClocked}h)
                              </span>
                            </div>
                          ) : (
                            <span className="cell-dash">0 ord</span>
                          )}
                        </td>

                        <td className="text-center">
                          {row.allMissedSlots.length > 0 ? (
                            <span className="missed-slots-pill">
                              {row.lateArrivalHours > 0 && (
                                <strong>{row.lateArrivalHours}h Late: </strong>
                              )}
                              {row.allMissedSlots.slice(0, 3).map(formatAuditSlotLabel).join(', ')}
                              {row.allMissedSlots.length > 3 &&
                                ` +${row.allMissedSlots.length - 3} more`}
                            </span>
                          ) : (
                            <span className="text-xs text-muted">—</span>
                          )}
                        </td>

                        <td className="text-left">
                          <select
                            className="form-control audit-remark-select"
                            value={currentReason}
                            onChange={(e) =>
                              handleReasonChange(row.normalizedName, e.target.value)
                            }
                            disabled={saving || !isWithinRetention}
                            aria-label={`Remark for ${row.riderName}`}
                          >
                            <option value="">-- Select Remark --</option>
                            {remarkOptions.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                          {savedObj?.remarkReason && savedObj.remarkReason === currentReason && (
                            <span className="audit-remark-saved-hint">
                              ✓ Logged{savedObj.updatedBy ? ` by ${savedObj.updatedBy}` : ''}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {errorMsg && <div className="alert alert-danger py-xs mt-sm">{errorMsg}</div>}
          {successMsg && <div className="alert alert-success py-xs mt-sm">{successMsg}</div>}
        </div>

        <div className="modal-footer">
          {onDownloadReport && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleDownloadClick}
              disabled={saving || downloadingReport}
              title="Download PNG report with total riders, reasons pivot, and 3-day improvement trend"
            >
              {downloadingReport ? '⏳ Generating PNG...' : '📷 Download Report'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            disabled={saving}
          >
            Close
          </button>
          {categoryRiders.length > 0 && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleSave}
              disabled={saving || !isWithinRetention}
            >
              {saving ? 'Saving Remarks...' : 'Save Remarks'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

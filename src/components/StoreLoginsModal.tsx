import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { StoreMaster } from '../domain/types';
import {
  extractIndian10Digits,
  formatIndianPhoneDisplay,
} from '../services/authService';
import {
  type PortalUserRecord,
  type PortalUserRole,
  createPortalUser,
  deletePortalUser,
  fetchPortalUsers,
  setPortalUserActive,
  updatePortalUser,
} from '../services/storeUserService';

interface StoreLoginsModalProps {
  stores: StoreMaster[];
  currentUserId?: string;
  isOpen: boolean;
  onClose: () => void;
}

const ROLE_META: Record<
  PortalUserRole,
  { label: string; shortLabel: string; description: string; badgeClass: string }
> = {
  admin: {
    label: 'Admin',
    shortLabel: 'Admin — All Stores',
    description: 'Full access to all stores, Today Dashboard, and User Access Management.',
    badgeClass: 'role-pill-admin',
  },
  sfm: {
    label: 'SFM',
    shortLabel: 'SFM — Multiple Stores',
    description: 'Senior Fleet Manager — tagged to multiple stores with scoped Today Dashboard.',
    badgeClass: 'role-pill-sfm',
  },
  fm: {
    label: 'FM',
    shortLabel: 'FM — Single Store',
    description: 'Fleet Manager — strictly locked to a single assigned store.',
    badgeClass: 'role-pill-fm',
  },
};

export const StoreLoginsModal: React.FC<StoreLoginsModalProps> = ({
  stores,
  currentUserId,
  isOpen,
  onClose,
}) => {
  const [users, setUsers] = useState<PortalUserRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Form state (supports both Add and Edit)
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [phoneDigits, setPhoneDigits] = useState('');
  const [fullName, setFullName] = useState('');
  const [role, setRole] = useState<PortalUserRole>('fm');
  const [selectedStoreIds, setSelectedStoreIds] = useState<string[]>(() =>
    stores[0]?.id ? [stores[0].id] : []
  );

  const resetForm = useCallback(() => {
    setEditingUserId(null);
    setPhoneDigits('');
    setFullName('');
    setRole('fm');
    setSelectedStoreIds(stores[0]?.id ? [stores[0].id] : []);
  }, [stores]);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPortalUsers();
      if (res.error) {
        setError(res.error);
      } else {
        setUsers(res.users);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      void loadUsers();
      setSuccessMsg(null);
      setError(null);
    }
  }, [isOpen, loadUsers]);

  useEffect(() => {
    if (!editingUserId && role !== 'admin' && selectedStoreIds.length === 0 && stores[0]?.id) {
      setSelectedStoreIds([stores[0].id]);
    }
  }, [editingUserId, role, selectedStoreIds.length, stores]);

  const roleCounts = useMemo(() => {
    let admin = 0;
    let sfm = 0;
    let fm = 0;
    for (const u of users) {
      if (u.role === 'admin') admin += 1;
      else if (u.role === 'sfm') sfm += 1;
      else fm += 1;
    }
    return { admin, sfm, fm };
  }, [users]);

  if (!isOpen) return null;

  const isEditingSelf = Boolean(editingUserId && currentUserId && editingUserId === currentUserId);

  const handleRoleChange = (nextRole: PortalUserRole) => {
    setError(null);
    setRole(nextRole);
    if (nextRole === 'admin') {
      setSelectedStoreIds([]);
    } else if (nextRole === 'fm') {
      const firstValid = selectedStoreIds[0] || stores[0]?.id;
      setSelectedStoreIds(firstValid ? [firstValid] : []);
    } else if (nextRole === 'sfm') {
      if (selectedStoreIds.length === 0 && stores[0]?.id) {
        setSelectedStoreIds([stores[0].id]);
      }
    }
  };

  const handleToggleSfmStore = (storeId: string) => {
    setSelectedStoreIds((prev) =>
      prev.includes(storeId) ? prev.filter((id) => id !== storeId) : [...prev, storeId]
    );
  };

  const handleStartEdit = (user: PortalUserRecord) => {
    setError(null);
    setSuccessMsg(null);
    setEditingUserId(user.user_id);
    setPhoneDigits(extractIndian10Digits(user.phone));
    setFullName(user.full_name ?? '');
    setRole(user.role);
    setSelectedStoreIds(
      user.role === 'admin' ? [] : user.stores.map((s) => s.id)
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);

    if (phoneDigits.length !== 10) {
      setError('Please enter a valid 10-digit mobile number.');
      return;
    }

    if (role === 'fm' && selectedStoreIds.length !== 1) {
      setError('FM users must be assigned to exactly 1 store.');
      return;
    }

    if (role === 'sfm' && selectedStoreIds.length < 1) {
      setError('SFM users must be tagged to at least 1 store.');
      return;
    }

    setSaving(true);
    try {
      const res = editingUserId
        ? await updatePortalUser({
            userId: editingUserId,
            phone: phoneDigits,
            fullName: fullName.trim() || undefined,
            role,
            storeIds: role === 'admin' ? [] : selectedStoreIds,
          })
        : await createPortalUser({
            phone: phoneDigits,
            fullName: fullName.trim() || undefined,
            role,
            storeIds: role === 'admin' ? [] : selectedStoreIds,
          });

      if (!res.ok) {
        setError(res.error || 'Failed to save user access.');
      } else {
        if (res.users) {
          setUsers(res.users);
        } else {
          await loadUsers();
        }
        setSuccessMsg(
          res.message ||
            (editingUserId ? 'User access updated.' : 'User access provisioned.')
        );
        resetForm();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async (user: PortalUserRecord) => {
    setError(null);
    setSuccessMsg(null);
    setBusyUserId(user.user_id);
    try {
      const res = await setPortalUserActive(user.user_id, !user.is_active);
      if (!res.ok) {
        setError(res.error || 'Failed to update user status.');
      } else {
        if (res.users) setUsers(res.users);
        else await loadUsers();
        setSuccessMsg(
          `${formatIndianPhoneDisplay(user.phone)} is now ${
            !user.is_active ? 'Active' : 'Inactive'
          }.`
        );
      }
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDelete = async (user: PortalUserRecord) => {
    const label = user.full_name
      ? `${user.full_name} (${formatIndianPhoneDisplay(user.phone)})`
      : formatIndianPhoneDisplay(user.phone);

    const confirmed = window.confirm(
      `Permanently remove dashboard access for ${label}? They will no longer be able to receive OTPs or sign in.`
    );
    if (!confirmed) return;

    setError(null);
    setSuccessMsg(null);
    setBusyUserId(user.user_id);
    try {
      const res = await deletePortalUser(user.user_id);
      if (!res.ok) {
        setError(res.error || 'Failed to delete user.');
      } else {
        if (editingUserId === user.user_id) {
          resetForm();
        }
        if (res.users) setUsers(res.users);
        else await loadUsers();
        setSuccessMsg(`Deleted access for ${label}.`);
      }
    } finally {
      setBusyUserId(null);
    }
  };

  const canSubmit =
    !saving &&
    phoneDigits.length === 10 &&
    (role === 'admin' ||
      (role === 'fm' && selectedStoreIds.length === 1) ||
      (role === 'sfm' && selectedStoreIds.length >= 1));

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="store-logins-title"
      onClick={onClose}
    >
      <div
        className="modal-card modal-wide portal-access-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header portal-access-header">
          <div className="flex-row items-center gap-sm">
            <span className="badge badge-primary">Admin Only</span>
            <div>
              <h2 id="store-logins-title" className="modal-title" style={{ margin: 0 }}>
                Manage User Access
              </h2>
              <p className="portal-access-subtitle">
                Provision mobile numbers (+91), assign roles (Admin, SFM, FM), and control store access.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            aria-label="Close modal"
          >
            ×
          </button>
        </div>

        <div className="modal-body portal-access-body">
          {error && (
            <div className="alert alert-error mb-md" role="alert">
              <strong>Error:</strong> {error}
            </div>
          )}

          {successMsg && (
            <div className="alert alert-success mb-md" role="status">
              <strong>Success:</strong> {successMsg}
            </div>
          )}

          {/* Add / Edit User Form */}
          <form onSubmit={handleSubmit} className={`portal-access-form-card ${editingUserId ? 'is-editing' : ''}`}>
            <div className="portal-access-form-head">
              <div className="flex-row items-center gap-xs">
                <h3 className="portal-access-section-title">
                  {editingUserId ? 'Edit User Assignment' : 'Add New Mobile User'}
                </h3>
                {editingUserId && (
                  <span className="badge badge-warning" style={{ fontSize: '0.68rem' }}>
                    Editing
                  </span>
                )}
              </div>
              {editingUserId && (
                <button
                  type="button"
                  className="portal-action-btn"
                  onClick={resetForm}
                  disabled={saving}
                >
                  Cancel Edit
                </button>
              )}
            </div>

            <div className="portal-access-form-grid">
              <div className="form-group mb-0">
                <label htmlFor="portal-user-phone">Mobile Number *</label>
                <div className="phone-input-group">
                  <span className="phone-prefix-pill">+91</span>
                  <input
                    id="portal-user-phone"
                    type="tel"
                    inputMode="numeric"
                    required
                    placeholder="10-digit mobile"
                    maxLength={14}
                    value={phoneDigits}
                    onChange={(e) => setPhoneDigits(extractIndian10Digits(e.target.value))}
                    disabled={saving}
                  />
                </div>
              </div>

              <div className="form-group mb-0">
                <label htmlFor="portal-user-name">Full Name</label>
                <input
                  id="portal-user-name"
                  type="text"
                  placeholder="e.g. Ramesh Kumar"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  disabled={saving}
                />
              </div>

              <div className="form-group mb-0">
                <label htmlFor="portal-user-role">Role *</label>
                <select
                  id="portal-user-role"
                  className="input-select"
                  value={role}
                  onChange={(e) => handleRoleChange(e.target.value as PortalUserRole)}
                  disabled={saving || isEditingSelf}
                >
                  <option value="fm">{ROLE_META.fm.shortLabel}</option>
                  <option value="sfm">{ROLE_META.sfm.shortLabel}</option>
                  <option value="admin">{ROLE_META.admin.shortLabel}</option>
                </select>
              </div>
            </div>

            {/* Store Assignment Strip */}
            <div className="portal-access-store-row">
              <div className="portal-access-store-picker">
                <div className="portal-access-store-label-row">
                  <label className="portal-access-field-label">
                    {role === 'admin'
                      ? 'Store Access'
                      : role === 'sfm'
                        ? `Tagged Stores * (${selectedStoreIds.length} selected)`
                        : 'Assigned Store *'}
                  </label>
                  <span className="portal-access-hint">{ROLE_META[role].description}</span>
                </div>

                {role === 'admin' ? (
                  <div className="portal-all-stores-chip">
                    <span className="role-pill role-pill-admin">All Stores</span>
                    <span>Automatic access to every active store &amp; user management</span>
                  </div>
                ) : role === 'fm' ? (
                  <select
                    aria-label="Assigned store for FM"
                    className="input-select portal-fm-store-select"
                    value={selectedStoreIds[0] ?? ''}
                    onChange={(e) =>
                      setSelectedStoreIds(e.target.value ? [e.target.value] : [])
                    }
                    disabled={saving}
                  >
                    <option value="">-- Select 1 store --</option>
                    {stores.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.store_code} — {s.store_name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="sfm-store-pills-grid">
                    {stores.map((s) => {
                      const checked = selectedStoreIds.includes(s.id);
                      return (
                        <label
                          key={s.id}
                          className={`sfm-store-pill ${checked ? 'selected' : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleSfmStore(s.id)}
                            disabled={saving}
                          />
                          <span className="font-semibold">{s.store_code}</span>
                          <span className="sfm-store-pill-name">{s.store_name}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="portal-access-submit-col">
                <button
                  type="submit"
                  className="btn btn-primary btn-sm portal-access-submit-btn"
                  disabled={!canSubmit}
                >
                  {saving
                    ? 'Saving...'
                    : editingUserId
                      ? 'Save Changes'
                      : '+ Add User Access'}
                </button>
              </div>
            </div>
          </form>

          {/* Registered Users List */}
          <div className="portal-users-section">
            <div className="portal-users-list-header">
              <div className="flex-row items-center gap-xs">
                <h3 className="portal-access-section-title">
                  Registered Users ({users.length})
                </h3>
              </div>
              <div className="portal-role-summary-chips">
                <span className="role-pill role-pill-admin">{roleCounts.admin} Admin</span>
                <span className="role-pill role-pill-sfm">{roleCounts.sfm} SFM</span>
                <span className="role-pill role-pill-fm">{roleCounts.fm} FM</span>
              </div>
            </div>

            <div className="portal-users-table-wrap">
              <table className="portal-users-table">
                <thead>
                  <tr>
                    <th>User &amp; Mobile</th>
                    <th>Role</th>
                    <th>Tagged Store(s)</th>
                    <th>Status</th>
                    <th className="col-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr>
                      <td colSpan={5} className="portal-users-empty-cell">
                        <div className="spinner" style={{ margin: '0 auto' }} aria-hidden="true" />
                        <p className="portal-access-hint mt-sm">Loading registered users...</p>
                      </td>
                    </tr>
                  ) : users.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="portal-users-empty-cell">
                        No mobile users configured yet. Add one above to grant SMS OTP access.
                      </td>
                    </tr>
                  ) : (
                    users.map((u) => {
                      const isSelf = Boolean(currentUserId && u.user_id === currentUserId);
                      const isBusy = busyUserId === u.user_id;
                      const isEditingRow = editingUserId === u.user_id;
                      const meta = ROLE_META[u.role];
                      return (
                        <tr
                          key={u.user_id}
                          className={`${isEditingRow ? 'is-editing-row' : ''} ${
                            !u.is_active ? 'is-inactive-row' : ''
                          }`}
                        >
                          <td>
                            <div className="portal-user-identity">
                              <div className="portal-user-name-line">
                                <span className="portal-user-name">
                                  {u.full_name || 'Unnamed User'}
                                </span>
                                {isSelf && (
                                  <span className="portal-you-tag">You</span>
                                )}
                              </div>
                              <span className="portal-user-phone font-mono">
                                {formatIndianPhoneDisplay(u.phone)}
                              </span>
                            </div>
                          </td>
                          <td>
                            <span className={`role-pill ${meta.badgeClass}`}>
                              {meta.label}
                            </span>
                          </td>
                          <td>
                            {u.role === 'admin' ? (
                              <span className="portal-store-tag portal-store-tag-all">
                                All Stores
                              </span>
                            ) : u.stores.length === 0 ? (
                              <span className="portal-access-hint">No store tagged</span>
                            ) : (
                              <div className="portal-store-tags-wrap">
                                {u.stores.map((s) => (
                                  <span
                                    key={s.id}
                                    className="portal-store-tag"
                                    title={s.store_name}
                                  >
                                    {s.store_code}
                                  </span>
                                ))}
                              </div>
                            )}
                          </td>
                          <td>
                            <span
                              className={`portal-status-pill ${
                                u.is_active ? 'status-active' : 'status-inactive'
                              }`}
                            >
                              <span className="portal-status-dot" aria-hidden="true" />
                              {u.is_active ? 'Active' : 'Inactive'}
                            </span>
                          </td>
                          <td className="col-actions">
                            <div className="portal-row-actions">
                              <button
                                type="button"
                                className="portal-action-btn"
                                onClick={() => handleStartEdit(u)}
                                disabled={saving || isBusy}
                                title="Edit role, name, or tagged store(s)"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                className="portal-action-btn"
                                onClick={() => void handleToggleStatus(u)}
                                disabled={saving || isBusy || isSelf}
                                title={
                                  isSelf
                                    ? 'Cannot deactivate your own Admin account'
                                    : u.is_active
                                      ? 'Deactivate login access'
                                      : 'Reactivate login access'
                                }
                              >
                                {u.is_active ? 'Deactivate' : 'Activate'}
                              </button>
                              <button
                                type="button"
                                className="portal-action-btn portal-action-danger"
                                onClick={() => void handleDelete(u)}
                                disabled={saving || isBusy || isSelf}
                                title={
                                  isSelf
                                    ? 'Cannot delete your own Admin account'
                                    : 'Permanently delete access'
                                }
                              >
                                Delete
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div className="modal-footer portal-access-footer">
          <span className="portal-access-hint">
            Changes sync immediately to SMS OTP allowlist and store permissions.
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

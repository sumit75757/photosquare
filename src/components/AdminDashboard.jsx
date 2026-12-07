import { useEffect, useMemo, useRef, useState } from 'react';
import { getStoredDriveToken } from '../firebase';
import {
  apiRequest,
  getActiveAdminActor,
  setActiveAdminActor,
  subscribeRealtime,
} from '../utils/api';
import { extractFaceDescriptorsFromFile } from '../utils/faceMatcher';
import { compressImageToLimit, formatBytes } from '../utils/compressImage';
import {
  findOrCreateFolderPath,
  shareFolderPublicly,
  uploadFileToDrive,
} from '../utils/googleDrive';

const TABS = [
  { id: 'events', label: 'Events & Calendar' },
  { id: 'albums', label: 'Albums & Drive Links' },
  { id: 'upload', label: 'Bulk Upload' },
  { id: 'preview', label: 'Gallery Preview & Face Review' },
  { id: 'team', label: 'Team & Access' },
  { id: 'logs', label: 'Notifications & Audit' },
  { id: 'settings', label: 'Studio & Retention' },
];

const TASK_STATUSES = ['shooting', 'uploading', 'editing', 'delivered'];

export default function AdminDashboard({ user, onOpenClientMode }) {
  const [activeTab, setActiveTab] = useState('events');
  const [health, setHealth] = useState(null);
  const [studio, setStudio] = useState({});
  const [team, setTeam] = useState([]);
  const [events, setEvents] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [selectedEventId, setSelectedEventId] = useState('');
  const [eventPhotos, setEventPhotos] = useState([]);
  const [eventClients, setEventClients] = useState([]);
  const [eventAlbums, setEventAlbums] = useState([]);
  const [selectedAlbumId, setSelectedAlbumId] = useState('');
  const [newAlbum, setNewAlbum] = useState({
    name: '',
    description: '',
    driveShareUrl: '',
    generateDriveLink: true,
    allowClientDriveLink: true,
  });
  const [actorId, setActorId] = useState(getActiveAdminActor().id);
  const [banner, setBanner] = useState({ type: '', text: '' });

  // Event creation form
  const [newEvent, setNewEvent] = useState({
    name: '',
    date: new Date().toISOString().slice(0, 10),
    time: '10:00',
    location: '',
    clientName: '',
    clientPhone: '',
    clientEmail: '',
    assignedIds: [],
  });

  // Team invite form
  const [inviteForm, setInviteForm] = useState({
    name: '',
    email: '',
    phone: '',
    role: 'editor',
  });

  // Bulk upload state
  const [uploadFiles, setUploadFiles] = useState([]);
  const [extractFacesOnUpload, setExtractFacesOnUpload] = useState(false);
  const [includeOriginals, setIncludeOriginals] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState({ done: 0, total: 0, failed: 0 });
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);

  // Preview filter
  const [previewClientId, setPreviewClientId] = useState('all');
  const [onlyPendingReview, setOnlyPendingReview] = useState(false);
  const [previewLimit, setPreviewLimit] = useState(60);

  const currentActor = useMemo(() => {
    return team.find((m) => m.id === actorId) || getActiveAdminActor();
  }, [team, actorId]);

  const isOwner = currentActor?.role === 'owner';
  const canEdit = currentActor?.role === 'owner' || currentActor?.role === 'editor';

  function notify(type, text) {
    setBanner({ type, text });
    setTimeout(() => setBanner((prev) => (prev.text === text ? { type: '', text: '' } : prev)), 5000);
  }

  async function loadCoreData() {
    try {
      const [h, s, t, e, n, a] = await Promise.all([
        apiRequest('/health'),
        apiRequest('/studio'),
        apiRequest('/team'),
        apiRequest('/events'),
        apiRequest('/notifications'),
        apiRequest('/audit-logs'),
      ]);
      setHealth(h);
      setStudio(s);
      setTeam(t);
      setEvents(e);
      setNotifications(n);
      setAuditLogs(a);
      if (!selectedEventId && e.length > 0) {
        setSelectedEventId(e[0].id);
      }
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function loadSelectedEventPhotos(evId) {
    if (!evId) {
      setEventPhotos([]);
      setEventClients([]);
      setEventAlbums([]);
      return;
    }
    try {
      const [data, albumsData] = await Promise.all([
        apiRequest(`/events/${evId}/photos`),
        apiRequest(`/events/${evId}/albums`),
      ]);
      setEventPhotos(data.photos || []);
      setEventClients(data.clients || []);
      setEventAlbums(albumsData || []);
    } catch (err) {
      notify('error', err.message);
    }
  }

  useEffect(() => {
    loadCoreData();
    const unsub = subscribeRealtime(() => {
      loadCoreData();
      if (selectedEventId) {
        loadSelectedEventPhotos(selectedEventId);
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    loadSelectedEventPhotos(selectedEventId);
  }, [selectedEventId]);

  function handleSwitchActor(memberId) {
    const member = team.find((m) => m.id === memberId);
    if (member) {
      setActorId(member.id);
      setActiveAdminActor(member);
      notify('success', `Switched active role view to ${member.name} (${member.role}).`);
    }
  }

  async function handleCreateEvent(e) {
    e.preventDefault();
    try {
      const assignments = newEvent.assignedIds.map((memberId) => ({
        memberId,
        taskStatus: 'shooting',
      }));
      const created = await apiRequest('/events', {
        method: 'POST',
        body: JSON.stringify({ ...newEvent, assignments }),
      });
      setNewEvent({
        name: '',
        date: new Date().toISOString().slice(0, 10),
        time: '10:00',
        location: '',
        clientName: '',
        clientPhone: '',
        clientEmail: '',
        assignedIds: [],
      });
      setSelectedEventId(created.id);
      notify('success', `Event "${created.name}" created with code ${created.eventCode}.`);
      loadCoreData();
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleCreateAlbum(e) {
    e.preventDefault();
    if (!selectedEventId) {
      notify('error', 'Select an event first.');
      return;
    }
    try {
      const created = await apiRequest(`/events/${selectedEventId}/albums`, {
        method: 'POST',
        body: JSON.stringify(newAlbum),
      });
      setNewAlbum({
        name: '',
        description: '',
        driveShareUrl: '',
        generateDriveLink: true,
        allowClientDriveLink: true,
      });
      notify(
        'success',
        created.note
          ? `Album "${created.name}" created. (${created.note})`
          : `Album "${created.name}" created.`
      );
      loadSelectedEventPhotos(selectedEventId);
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleToggleAlbumClientLink(album) {
    try {
      await apiRequest(`/albums/${album.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ allowClientDriveLink: !album.allowClientDriveLink }),
      });
      loadSelectedEventPhotos(selectedEventId);
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleDeleteAlbum(albumId) {
    try {
      await apiRequest(`/albums/${albumId}`, { method: 'DELETE' });
      loadSelectedEventPhotos(selectedEventId);
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleSyncAlbum(albumId) {
    try {
      const res = await apiRequest(`/albums/${albumId}/sync`, { method: 'POST' });
      notify(
        'success',
        `Synced Drive album: imported ${res.imported} new photo(s) (${res.totalFound} total found in Drive).`
      );
      loadSelectedEventPhotos(selectedEventId);
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleSyncAllEventAlbums() {
    const driveAlbums = eventAlbums.filter((a) => a.driveFolderId);
    if (driveAlbums.length === 0) {
      notify('error', 'No albums with a Google Drive link found for this event.');
      return;
    }
    let totalImported = 0;
    try {
      for (const alb of driveAlbums) {
        const res = await apiRequest(`/albums/${alb.id}/sync`, { method: 'POST' });
        totalImported += res.imported || 0;
      }
      notify('success', `Synced ${driveAlbums.length} Drive album(s): ${totalImported} new photo(s) imported.`);
      loadSelectedEventPhotos(selectedEventId);
    } catch (err) {
      notify('error', err.message);
    }
  }

  function handleCopyLink(url) {
    navigator.clipboard?.writeText(url);
    notify('success', 'Drive shareable link copied to clipboard.');
  }

  async function handleToggleEventFlag(ev, field) {
    try {
      await apiRequest(`/events/${ev.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ [field]: !ev[field] }),
      });
      loadCoreData();
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleUpdateAssignmentStatus(ev, memberId, taskStatus) {
    try {
      const assignments = (ev.assignments || []).map((a) =>
        a.memberId === memberId ? { ...a, taskStatus } : a
      );
      await apiRequest(`/events/${ev.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ assignments }),
      });
      loadCoreData();
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleSendReminder(ev, type) {
    try {
      const res = await apiRequest(`/events/${ev.id}/remind`, {
        method: 'POST',
        body: JSON.stringify({ type }),
      });
      notify('success', `Sent ${type} reminder to ${res.sentCount} assigned team member(s).`);
      loadCoreData();
    } catch (err) {
      notify('error', err.message);
    }
  }

  function handleAddFiles(fileList) {
    const imgs = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));
    setUploadFiles((prev) => [...prev, ...imgs]);
  }

  async function handleStartBulkUpload() {
    if (!selectedEventId) {
      notify('error', 'Please select or create an Event first.');
      return;
    }
    if (uploadFiles.length === 0) return;

    setUploading(true);
    setUploadProgress({ done: 0, total: uploadFiles.length, failed: 0 });

    let done = 0;
    let failed = 0;
    const driveToken = getStoredDriveToken();

    try {
      // Fast parallel path when signed in with Google Drive (works on Cloudflare Workers & Node)
      if (driveToken && selectedEvent) {
        const safeName = `${selectedEvent.name.replace(/\s+/g, '_')}_${selectedEvent.date}`;
        const originalsFolderId = await findOrCreateFolderPath(driveToken, `PhotoSquare/${safeName}/originals`);
        const previewsFolderId = await findOrCreateFolderPath(driveToken, `PhotoSquare/${safeName}/previews`);
        await shareFolderPublicly(driveToken, previewsFolderId).catch(() => {});

        const CONCURRENCY = 5;
        let cursor = 0;
        let pendingFlush = [];

        async function flushRegistered() {
          if (pendingFlush.length === 0) return;
          const toSend = pendingFlush;
          pendingFlush = [];
          await apiRequest('/photos/register', {
            method: 'POST',
            body: JSON.stringify({
              eventId: selectedEventId,
              albumId: selectedAlbumId || '',
              items: toSend,
            }),
          });
        }

        async function worker() {
          while (cursor < uploadFiles.length) {
            const file = uploadFiles[cursor++];
            try {
              const [compressed, faceDescriptors] = await Promise.all([
                compressImageToLimit(file),
                extractFacesOnUpload ? extractFaceDescriptorsFromFile(file) : Promise.resolve([]),
              ]);

              const prevUp = await uploadFileToDrive({
                accessToken: driveToken,
                blob: compressed.blob,
                fileName: compressed.fileName,
                mimeType: 'image/jpeg',
                folderId: previewsFolderId,
              });

              let origId = prevUp.id;
              if (includeOriginals) {
                const origUp = await uploadFileToDrive({
                  accessToken: driveToken,
                  blob: file,
                  fileName: file.name,
                  mimeType: file.type || 'image/jpeg',
                  folderId: originalsFolderId,
                });
                origId = origUp.id;
              }

              pendingFlush.push({
                originalName: file.name,
                driveOriginalId: `drive-public:${origId}`,
                drivePreviewId: `drive-public:${prevUp.id}`,
                driveFolderPath: `/${safeName}`,
                sizeOriginal: includeOriginals ? file.size : compressed.blob.size,
                sizePreview: compressed.blob.size,
                faceDescriptors,
              });

              if (pendingFlush.length >= 10) {
                await flushRegistered();
              }
            } catch {
              failed++;
            } finally {
              done++;
              setUploadProgress({ done, total: uploadFiles.length, failed });
            }
          }
        }

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uploadFiles.length) }, worker));
        await flushRegistered();
      } else {
        // Compress in browser first (5 workers), then upload lightweight <=1 MB JPEGs in parallel
        const CONCURRENCY = 5;
        const compressedFiles = new Array(uploadFiles.length);
        let compCursor = 0;

        async function compressWorker() {
          while (compCursor < uploadFiles.length) {
            const idx = compCursor++;
            const file = uploadFiles[idx];
            if (includeOriginals) {
              compressedFiles[idx] = file;
            } else {
              const res = await compressImageToLimit(file);
              compressedFiles[idx] = new File([res.blob], res.fileName, { type: 'image/jpeg' });
            }
          }
        }

        await Promise.all(
          Array.from({ length: Math.min(CONCURRENCY, uploadFiles.length) }, compressWorker)
        );

        const chunks = [];
        for (let i = 0; i < compressedFiles.length; i += 4) {
          chunks.push(compressedFiles.slice(i, i + 4));
        }

        let cursor = 0;

        async function worker() {
          while (cursor < chunks.length) {
            const batch = chunks[cursor++];
            const descriptorsMap = {};

            if (extractFacesOnUpload) {
              await Promise.all(
                batch.map(async (file, idx) => {
                  descriptorsMap[idx] = await extractFaceDescriptorsFromFile(file);
                })
              );
            }

            const formData = new FormData();
            formData.append('eventId', selectedEventId);
            if (selectedAlbumId) formData.append('albumId', selectedAlbumId);
            formData.append('faceDescriptorsJson', JSON.stringify(descriptorsMap));
            batch.forEach((f) => formData.append('files', f));

            let success = false;
            for (let attempt = 1; attempt <= 2 && !success; attempt++) {
              try {
                await apiRequest('/upload', {
                  method: 'POST',
                  body: formData,
                });
                success = true;
              } catch (err) {
                if (attempt === 2) {
                  failed += batch.length;
                  notify('error', err.message);
                }
              }
            }

            done += batch.length;
            setUploadProgress({ done, total: uploadFiles.length, failed });
          }
        }

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker));
      }
    } catch (err) {
      notify('error', err.message);
    }

    setUploading(false);
    setUploadFiles([]);
    if (failed === 0) {
      notify('success', `Uploaded ${done}/${uploadFiles.length} photos successfully.`);
    }
    loadSelectedEventPhotos(selectedEventId);
  }

  async function handleMatchAction(photoId, clientId, action) {
    try {
      await apiRequest(`/photos/${photoId}/matches`, {
        method: 'PATCH',
        body: JSON.stringify({ clientId, action }),
      });
      loadSelectedEventPhotos(selectedEventId);
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleTogglePhotoFlag(photo, field) {
    try {
      await apiRequest(`/photos/${photo.id}/matches`, {
        method: 'PATCH',
        body: JSON.stringify({ [field]: !photo[field] }),
      });
      loadSelectedEventPhotos(selectedEventId);
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleInviteMember(e) {
    e.preventDefault();
    try {
      await apiRequest('/team', {
        method: 'POST',
        body: JSON.stringify(inviteForm),
      });
      setInviteForm({ name: '', email: '', phone: '', role: 'editor' });
      notify('success', 'Team member added.');
      loadCoreData();
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleChangeMemberRole(memberId, role) {
    try {
      await apiRequest(`/team/${memberId}`, {
        method: 'PATCH',
        body: JSON.stringify({ role }),
      });
      loadCoreData();
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleRemoveMember(memberId) {
    try {
      await apiRequest(`/team/${memberId}`, { method: 'DELETE' });
      loadCoreData();
    } catch (err) {
      notify('error', err.message);
    }
  }

  async function handleSaveStudioSettings(e) {
    e.preventDefault();
    try {
      const updated = await apiRequest('/studio', {
        method: 'PUT',
        body: JSON.stringify(studio),
      });
      setStudio(updated);
      notify('success', 'Studio branding, compression, and retention settings saved.');
    } catch (err) {
      notify('error', err.message);
    }
  }

  const selectedEvent = events.find((e) => e.id === selectedEventId) || null;

  const filteredPreviewPhotos = useMemo(() => {
    return eventPhotos.filter((p) => {
      const matches = Object.values(p.matchedClients || {});
      if (onlyPendingReview) {
        return matches.some((m) => m.status === 'pending_review' || m.flaggedByClient);
      }
      if (previewClientId !== 'all') {
        const m = p.matchedClients?.[previewClientId];
        return (
          p.isPublicEventPhoto ||
          (m && (m.status === 'auto' || m.status === 'approved' || m.status === 'pending_review'))
        );
      }
      return true;
    });
  }, [eventPhotos, previewClientId, onlyPendingReview]);

  return (
    <div className="admin-shell">
      <div className="admin-topbar">
        <div>
          <h2 style={{ margin: 0 }}>{studio.name || 'Studio'} — Admin Control Center</h2>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            Signed in as {user?.email || currentActor.name} ·{' '}
            {health?.firebaseConnected ? 'Firebase RTDB Live' : 'Local RTDB Dev Store'} ·{' '}
            {health?.driveConnected ? 'Google Drive Service Account' : 'Local Private Vault'}
          </p>
        </div>

        <div className="row gap-sm" style={{ alignItems: 'center' }}>
          <label className="muted" style={{ fontSize: 12 }}>
            Active Role View:
          </label>
          <select
            className="select"
            value={actorId}
            onChange={(e) => handleSwitchActor(e.target.value)}
          >
            {team.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} ({m.role})
              </option>
            ))}
          </select>
          {selectedEvent && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onOpenClientMode?.(selectedEvent.eventCode)}
            >
              Open Client View ({selectedEvent.eventCode})
            </button>
          )}
        </div>
      </div>

      {banner.text && (
        <div className={`alert ${banner.type === 'error' ? 'alert-error' : 'alert-success'}`}>
          {banner.text}
        </div>
      )}

      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Total Events / Shoots</div>
          <div className="kpi-value">{events.length}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Published Galleries</div>
          <div className="kpi-value">{events.filter((e) => e.published).length}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Photos Ready</div>
          <div className="kpi-value">
            {events.reduce((sum, e) => sum + (e.readyCount || 0), 0)}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Pending Face Reviews</div>
          <div className="kpi-value">
            {events.reduce((sum, e) => sum + (e.pendingReviewCount || 0), 0)}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Team Members</div>
          <div className="kpi-value">{team.length}</div>
        </div>
      </div>

      <div className="tab-strip">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`tab-btn ${activeTab === t.id ? 'active' : ''}`}
            onClick={() => setActiveTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ── TAB 1: EVENTS & CALENDAR ───────────────────────────────────────── */}
      {activeTab === 'events' && (
        <div className="grid-two">
          <div className="card">
            <h3>Schedule New Event / Shoot</h3>
            <form onSubmit={handleCreateEvent} className="stack">
              <input
                className="input"
                placeholder="Event Name (e.g. Riya & Aarav Wedding)"
                value={newEvent.name}
                onChange={(e) => setNewEvent({ ...newEvent, name: e.target.value })}
                required
                disabled={!canEdit}
              />
              <div className="row gap-sm">
                <input
                  type="date"
                  className="input"
                  value={newEvent.date}
                  onChange={(e) => setNewEvent({ ...newEvent, date: e.target.value })}
                  required
                  disabled={!canEdit}
                />
                <input
                  type="time"
                  className="input"
                  value={newEvent.time}
                  onChange={(e) => setNewEvent({ ...newEvent, time: e.target.value })}
                  disabled={!canEdit}
                />
              </div>
              <input
                className="input"
                placeholder="Venue / Location"
                value={newEvent.location}
                onChange={(e) => setNewEvent({ ...newEvent, location: e.target.value })}
                disabled={!canEdit}
              />
              <input
                className="input"
                placeholder="Client Name"
                value={newEvent.clientName}
                onChange={(e) => setNewEvent({ ...newEvent, clientName: e.target.value })}
                disabled={!canEdit}
              />
              <div className="row gap-sm">
                <input
                  className="input"
                  placeholder="Client Phone (+91...)"
                  value={newEvent.clientPhone}
                  onChange={(e) => setNewEvent({ ...newEvent, clientPhone: e.target.value })}
                  disabled={!canEdit}
                />
                <input
                  className="input"
                  placeholder="Client Email"
                  value={newEvent.clientEmail}
                  onChange={(e) => setNewEvent({ ...newEvent, clientEmail: e.target.value })}
                  disabled={!canEdit}
                />
              </div>
              <div>
                <label className="muted" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                  Assign Photographers / Editors
                </label>
                <div className="chip-group">
                  {team.map((m) => {
                    const checked = newEvent.assignedIds.includes(m.id);
                    return (
                      <label key={m.id} className={`chip ${checked ? 'selected' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const next = checked
                              ? newEvent.assignedIds.filter((id) => id !== m.id)
                              : [...newEvent.assignedIds, m.id];
                            setNewEvent({ ...newEvent, assignedIds: next });
                          }}
                          disabled={!canEdit}
                        />
                        {m.name} ({m.role})
                      </label>
                    );
                  })}
                </div>
              </div>
              <button type="submit" className="btn btn-primary" disabled={!canEdit}>
                Create Shoot & Generate Event Code
              </button>
            </form>
          </div>

          <div className="card">
            <h3>Upcoming & Past Shoots ({events.length})</h3>
            {events.length === 0 ? (
              <p className="muted">No events scheduled yet. Create one to start uploading.</p>
            ) : (
              <div className="stack">
                {events.map((ev) => (
                  <div
                    key={ev.id}
                    className={`event-row ${selectedEventId === ev.id ? 'active-row' : ''}`}
                    onClick={() => setSelectedEventId(ev.id)}
                  >
                    <div className="row between">
                      <div>
                        <strong>{ev.name}</strong>{' '}
                        <span className="badge">{ev.eventCode}</span>
                        {ev.archived && <span className="badge badge-warn">Archived</span>}
                      </div>
                      <span className="muted" style={{ fontSize: 12 }}>
                        {ev.date} · {ev.time}
                      </span>
                    </div>
                    <p className="muted" style={{ fontSize: 12, margin: '4px 0' }}>
                      {ev.location || 'No venue'} · Client: {ev.clientName || 'N/A'} ·{' '}
                      {ev.readyCount || 0}/{ev.photoCount || 0} ready
                      {ev.pendingReviewCount > 0 && ` · ${ev.pendingReviewCount} face reviews`}
                    </p>

                    {(ev.assignments || []).length > 0 && (
                      <div className="stack" style={{ marginTop: 6, gap: 4 }}>
                        {ev.assignments.map((a) => {
                          const member = team.find((m) => m.id === a.memberId);
                          return (
                            <div key={a.memberId} className="row between" style={{ fontSize: 12 }}>
                              <span>{member?.name || a.memberId}</span>
                              <select
                                className="select select-sm"
                                value={a.taskStatus}
                                disabled={!canEdit}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  handleUpdateAssignmentStatus(ev, a.memberId, e.target.value)
                                }
                              >
                                {TASK_STATUSES.map((st) => (
                                  <option key={st} value={st}>
                                    {st}
                                  </option>
                                ))}
                              </select>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <div className="row gap-sm" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!canEdit}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleEventFlag(ev, 'published');
                        }}
                      >
                        {ev.published ? 'Unpublish Gallery' : 'Publish Gallery'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!canEdit}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleEventFlag(ev, 'releasedForDownload');
                        }}
                      >
                        {ev.releasedForDownload ? 'Lock Originals' : 'Release Originals'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!canEdit}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSendReminder(ev, '48h');
                        }}
                      >
                        Send 48h Reminder
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!canEdit}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSendReminder(ev, '2h');
                        }}
                      >
                        Send 2h Reminder
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── TAB: ALBUMS & DRIVE LINKS ──────────────────────────────────────── */}
      {activeTab === 'albums' && (
        <div className="grid-two">
          <div className="card">
            <h3>Create Album with Google Drive Shareable Link</h3>
            <div style={{ marginBottom: 12 }}>
              <label className="muted" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                Target Event
              </label>
              <select
                className="select"
                value={selectedEventId}
                onChange={(e) => setSelectedEventId(e.target.value)}
              >
                <option value="">-- Select Event --</option>
                {events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name} ({ev.date}) [{ev.eventCode}]
                  </option>
                ))}
              </select>
            </div>
            <form onSubmit={handleCreateAlbum} className="stack">
              <input
                className="input"
                placeholder="Album Name (e.g. Haldi, Sangeet, Reception)"
                value={newAlbum.name}
                onChange={(e) => setNewAlbum({ ...newAlbum, name: e.target.value })}
                required
                disabled={!canEdit}
              />
              <input
                className="input"
                placeholder="Short description (optional)"
                value={newAlbum.description}
                onChange={(e) => setNewAlbum({ ...newAlbum, description: e.target.value })}
                disabled={!canEdit}
              />
              <input
                className="input"
                placeholder="Paste Google Drive Shareable Link (or auto-generate below)"
                value={newAlbum.driveShareUrl}
                onChange={(e) => setNewAlbum({ ...newAlbum, driveShareUrl: e.target.value })}
                disabled={!canEdit}
              />
              <label className="row gap-xs" style={{ fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={newAlbum.generateDriveLink}
                  onChange={(e) =>
                    setNewAlbum({ ...newAlbum, generateDriveLink: e.target.checked })
                  }
                  disabled={!canEdit}
                />
                Auto-create &amp; share Drive folder (when Service Account is connected)
              </label>
              <label className="row gap-xs" style={{ fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={newAlbum.allowClientDriveLink}
                  onChange={(e) =>
                    setNewAlbum({ ...newAlbum, allowClientDriveLink: e.target.checked })
                  }
                  disabled={!canEdit}
                />
                Show Drive link in Client Gallery
              </label>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!canEdit || !selectedEventId}
              >
                Create Album
              </button>
            </form>
          </div>

          <div className="card">
            <h3>
              Event Albums ({eventAlbums.length}) {selectedEvent ? `— ${selectedEvent.name}` : ''}
            </h3>
            {eventAlbums.length === 0 ? (
              <p className="muted">No albums yet for this event. Create one to organize photos and share Drive links.</p>
            ) : (
              <div className="stack">
                {eventAlbums.map((alb) => (
                  <div key={alb.id} className="status-item">
                    <div className="row between">
                      <strong>{alb.name}</strong>
                      <span className="badge">
                        {alb.allowClientDriveLink ? 'Client Link Visible' : 'Admin Only'}
                      </span>
                    </div>
                    {alb.description && (
                      <p className="muted" style={{ fontSize: 12, margin: '4px 0' }}>
                        {alb.description}
                      </p>
                    )}
                    <div className="row gap-xs" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                      <a
                        href={`/gallery/${alb.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-xs btn-primary"
                      >
                        Open Client Gallery ↗
                      </a>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() =>
                          handleCopyLink(`${window.location.origin}/gallery/${alb.id}`)
                        }
                      >
                        Copy Client URL
                      </button>
                    </div>
                    {alb.driveShareUrl ? (
                      <div className="row gap-xs" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                        <a
                          href={alb.driveShareUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-xs btn-primary"
                        >
                          Open Drive Folder
                        </a>
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => handleCopyLink(alb.driveShareUrl)}
                        >
                          Copy Shareable Link
                        </button>
                        {canEdit && alb.driveFolderId && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => handleSyncAlbum(alb.id)}
                          >
                            Sync Photos from Drive
                          </button>
                        )}
                      </div>
                    ) : (
                      <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>
                        No Drive shareable link attached.
                      </p>
                    )}
                    {canEdit && (
                      <div className="row gap-xs" style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => handleToggleAlbumClientLink(alb)}
                        >
                          {alb.allowClientDriveLink ? 'Hide from Client' : 'Show to Client'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => handleDeleteAlbum(alb.id)}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── TAB 2: BULK UPLOAD ─────────────────────────────────────────────── */}
      {activeTab === 'upload' && (
        <div className="card">
          <h3>Bulk Photo Upload (Background Compression + Drive Sync)</h3>
          <div className="row gap-sm" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
            <select
              className="select"
              style={{ maxWidth: 320 }}
              value={selectedEventId}
              onChange={(e) => {
                setSelectedEventId(e.target.value);
                setSelectedAlbumId('');
              }}
            >
              <option value="">-- Select Target Event --</option>
              {events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.name} ({ev.date}) [{ev.eventCode}]
                </option>
              ))}
            </select>

            <select
              className="select"
              style={{ maxWidth: 260 }}
              value={selectedAlbumId}
              onChange={(e) => setSelectedAlbumId(e.target.value)}
            >
              <option value="">All / No Specific Album</option>
              {eventAlbums.map((alb) => (
                <option key={alb.id} value={alb.id}>
                  Album: {alb.name}
                </option>
              ))}
            </select>

            <label className="row gap-xs" style={{ fontSize: 13 }}>
              <input
                type="checkbox"
                checked={extractFacesOnUpload}
                onChange={(e) => setExtractFacesOnUpload(e.target.checked)}
              />
              Auto-extract face embeddings on upload
            </label>

            <label className="row gap-xs" style={{ fontSize: 13 }}>
              <input
                type="checkbox"
                checked={includeOriginals}
                onChange={(e) => setIncludeOriginals(e.target.checked)}
              />
              Also upload full-res originals (slower)
            </label>
          </div>

          <div
            className="dropzone"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              handleAddFiles(e.dataTransfer.files);
            }}
          >
            <p>Drag & drop hundreds of event photos here, or select files / a folder</p>
            <div className="row gap-sm" style={{ justifyContent: 'center' }}>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!canEdit}
                onClick={() => fileInputRef.current?.click()}
              >
                Select Photos
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!canEdit}
                onClick={() => folderInputRef.current?.click()}
              >
                Select Folder
              </button>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*"
              hidden
              onChange={(e) => handleAddFiles(e.target.files)}
            />
            <input
              ref={folderInputRef}
              type="file"
              webkitdirectory=""
              directory=""
              multiple
              hidden
              onChange={(e) => handleAddFiles(e.target.files)}
            />
          </div>

          {uploadFiles.length > 0 && (
            <div className="row between" style={{ marginTop: 12 }}>
              <span>
                <strong>{uploadFiles.length}</strong> photo(s) staged (
                {formatBytes(uploadFiles.reduce((s, f) => s + f.size, 0))})
              </span>
              <div className="row gap-sm">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setUploadFiles([])}
                  disabled={uploading}
                >
                  Clear
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleStartBulkUpload}
                  disabled={uploading || !canEdit || !selectedEventId}
                >
                  {uploading
                    ? `Uploading ${uploadProgress.done}/${uploadProgress.total}...`
                    : 'Upload & Queue Background Jobs'}
                </button>
              </div>
            </div>
          )}

          {eventPhotos.length > 0 && (
            <div style={{ marginTop: 20 }}>
              <h4>Background Processing Status ({eventPhotos.length} photos)</h4>
              <div className="status-list">
                {eventPhotos.slice(0, 25).map((p) => (
                  <div key={p.id} className="row between status-item">
                    <span>{p.originalName}</span>
                    <span className="muted" style={{ fontSize: 12 }}>
                      {p.status} · {p.facesDetected || 0} face(s) ·{' '}
                      {p.sizePreview ? `Preview ${formatBytes(p.sizePreview)}` : 'Pending'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── TAB 3: GALLERY PREVIEW & FACE REVIEW ───────────────────────────── */}
      {activeTab === 'preview' && (
        <div className="card">
          <div className="row between" style={{ flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
            <div>
              <h3 style={{ margin: 0 }}>
                Gallery Preview & Face-Match Review{' '}
                {selectedEvent ? `— ${selectedEvent.name}` : ''}
              </h3>
              <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
                Review low-confidence or client-flagged face matches before publishing.
              </p>
            </div>

            <div className="row gap-sm" style={{ flexWrap: 'wrap' }}>
              <select
                className="select"
                value={selectedEventId}
                onChange={(e) => setSelectedEventId(e.target.value)}
              >
                {events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name} ({ev.eventCode})
                  </option>
                ))}
              </select>

              <select
                className="select"
                value={previewClientId}
                onChange={(e) => setPreviewClientId(e.target.value)}
              >
                <option value="all">All Event Photos ({eventPhotos.length})</option>
                {eventClients.map((c) => (
                  <option key={c.id} value={c.id}>
                    Client: {c.name} ({c.phone || c.email || 'Guest'})
                  </option>
                ))}
              </select>

              <label className="row gap-xs" style={{ fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={onlyPendingReview}
                  onChange={(e) => setOnlyPendingReview(e.target.checked)}
                />
                Needs Review Only
              </label>

              {canEdit && eventAlbums.some((a) => a.driveFolderId) && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={handleSyncAllEventAlbums}
                >
                  Sync Drive Photos
                </button>
              )}
            </div>
          </div>

          {filteredPreviewPhotos.length === 0 ? (
            <p className="muted">No photos match the current filter.</p>
          ) : (
            <>
              <div className="photo-grid">
                {filteredPreviewPhotos.slice(0, previewLimit).map((photo) => {
                const matches = Object.values(photo.matchedClients || {});
                return (
                  <div key={photo.id} className="photo-card">
                    <div className="photo-thumb-wrap">
                      {photo.status === 'ready' ? (
                        <img
                          src={`/api/photos/${photo.id}/preview?admin=1&raw=1`}
                          alt={photo.originalName}
                          loading="lazy"
                        />
                      ) : (
                        <div className="photo-placeholder">{photo.status}</div>
                      )}
                    </div>
                    <div className="photo-meta">
                      <div className="row between" style={{ fontSize: 12 }}>
                        <strong className="truncate">{photo.originalName}</strong>
                        <span>{photo.facesDetected || 0} face(s)</span>
                      </div>

                      <div className="row gap-xs" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className={`btn btn-xs ${photo.isFeatured ? 'btn-primary' : ''}`}
                          disabled={!canEdit}
                          onClick={() => handleTogglePhotoFlag(photo, 'isFeatured')}
                        >
                          {photo.isFeatured ? 'Featured' : 'Feature'}
                        </button>
                        <button
                          type="button"
                          className={`btn btn-xs ${photo.isPublicEventPhoto ? 'btn-primary' : ''}`}
                          disabled={!canEdit}
                          onClick={() => handleTogglePhotoFlag(photo, 'isPublicEventPhoto')}
                        >
                          {photo.isPublicEventPhoto ? 'Event-Wide' : 'Make Event-Wide'}
                        </button>
                      </div>

                      {matches.length > 0 && (
                        <div className="stack" style={{ marginTop: 8, gap: 4 }}>
                          {matches.map((m) => (
                            <div key={m.clientId} className="match-pill">
                              <span>
                                {m.clientName} ({m.confidence}%) · <b>{m.status}</b>
                                {m.flaggedByClient ? ` [Flagged: ${m.flagReason}]` : ''}
                              </span>
                              {canEdit && (
                                <span className="row gap-xs">
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => handleMatchAction(photo.id, m.clientId, 'approve')}
                                  >
                                    ✓
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => handleMatchAction(photo.id, m.clientId, 'reject')}
                                  >
                                    ✕
                                  </button>
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
              </div>
              {filteredPreviewPhotos.length > previewLimit && (
                <div style={{ textAlign: 'center', marginTop: 18 }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setPreviewLimit((n) => n + 60)}
                  >
                    Load More ({filteredPreviewPhotos.length - previewLimit} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── TAB 4: TEAM & RBAC ─────────────────────────────────────────────── */}
      {activeTab === 'team' && (
        <div className="grid-two">
          <div className="card">
            <h3>Invite Team Member (Owner Only)</h3>
            <form onSubmit={handleInviteMember} className="stack">
              <input
                className="input"
                placeholder="Full Name"
                value={inviteForm.name}
                onChange={(e) => setInviteForm({ ...inviteForm, name: e.target.value })}
                required
                disabled={!isOwner}
              />
              <input
                className="input"
                type="email"
                placeholder="Email"
                value={inviteForm.email}
                onChange={(e) => setInviteForm({ ...inviteForm, email: e.target.value })}
                required
                disabled={!isOwner}
              />
              <input
                className="input"
                placeholder="Phone / WhatsApp (+91...)"
                value={inviteForm.phone}
                onChange={(e) => setInviteForm({ ...inviteForm, phone: e.target.value })}
                disabled={!isOwner}
              />
              <select
                className="select"
                value={inviteForm.role}
                onChange={(e) => setInviteForm({ ...inviteForm, role: e.target.value })}
                disabled={!isOwner}
              >
                <option value="owner">Owner / Super Admin</option>
                <option value="editor">Editor / Photographer</option>
                <option value="viewer">Viewer Only</option>
              </select>
              <button type="submit" className="btn btn-primary" disabled={!isOwner}>
                Invite Member
              </button>
            </form>
          </div>

          <div className="card">
            <h3>Team Directory ({team.length})</h3>
            <div className="stack">
              {team.map((m) => (
                <div key={m.id} className="row between status-item">
                  <div>
                    <strong>{m.name}</strong>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {m.email} {m.phone ? `· ${m.phone}` : ''}
                    </div>
                  </div>
                  <div className="row gap-xs">
                    <select
                      className="select select-sm"
                      value={m.role}
                      disabled={!isOwner}
                      onChange={(e) => handleChangeMemberRole(m.id, e.target.value)}
                    >
                      <option value="owner">owner</option>
                      <option value="editor">editor</option>
                      <option value="viewer">viewer</option>
                    </select>
                    {isOwner && m.id !== actorId && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => handleRemoveMember(m.id)}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── TAB 5: NOTIFICATIONS & AUDIT LOG ───────────────────────────────── */}
      {activeTab === 'logs' && (
        <div className="grid-two">
          <div className="card">
            <h3>Team Notifications & Alerts ({notifications.length})</h3>
            <div className="stack" style={{ maxHeight: 420, overflowY: 'auto' }}>
              {notifications.length === 0 ? (
                <p className="muted">No notifications sent yet.</p>
              ) : (
                notifications.map((n) => (
                  <div key={n.id} className="status-item">
                    <div className="row between" style={{ fontSize: 12 }}>
                      <strong>
                        [{n.type}] {n.channel.toUpperCase()} → {n.memberName || n.memberId}
                      </strong>
                      <span className="muted">{new Date(n.sentAt).toLocaleString()}</span>
                    </div>
                    <p style={{ margin: '4px 0 0', fontSize: 13 }}>{n.message}</p>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="card">
            <h3>Admin Audit Log ({auditLogs.length})</h3>
            <div className="stack" style={{ maxHeight: 420, overflowY: 'auto' }}>
              {auditLogs.map((log) => (
                <div key={log.id} className="status-item">
                  <div className="row between" style={{ fontSize: 12 }}>
                    <strong>{log.action}</strong>
                    <span className="muted">{new Date(log.timestamp).toLocaleString()}</span>
                  </div>
                  <p className="muted" style={{ margin: '2px 0 0', fontSize: 12 }}>
                    By {log.actorName} · {log.details || log.targetId}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── TAB 6: STUDIO BRANDING & RETENTION ─────────────────────────────── */}
      {activeTab === 'settings' && (
        <div className="card" style={{ maxWidth: 640 }}>
          <h3>Studio Branding, Compression & Data Retention</h3>
          <form onSubmit={handleSaveStudioSettings} className="stack">
            <label>
              Studio Name
              <input
                className="input"
                value={studio.name || ''}
                onChange={(e) => setStudio({ ...studio, name: e.target.value })}
                disabled={!isOwner}
              />
            </label>
            <label>
              Tagline
              <input
                className="input"
                value={studio.tagline || ''}
                onChange={(e) => setStudio({ ...studio, tagline: e.target.value })}
                disabled={!isOwner}
              />
            </label>
            <label>
              Watermark Text
              <input
                className="input"
                value={studio.watermarkText || ''}
                onChange={(e) => setStudio({ ...studio, watermarkText: e.target.value })}
                disabled={!isOwner}
              />
            </label>
            <div className="row gap-sm">
              <label style={{ flex: 1 }}>
                Primary Theme Color
                <input
                  type="color"
                  className="input"
                  value={studio.primaryColor || '#4f46e5'}
                  onChange={(e) => setStudio({ ...studio, primaryColor: e.target.value })}
                  disabled={!isOwner}
                />
              </label>
              <label style={{ flex: 1 }}>
                Preview Max Edge (px)
                <input
                  type="number"
                  className="input"
                  value={studio.previewMaxEdge || 1920}
                  onChange={(e) =>
                    setStudio({ ...studio, previewMaxEdge: Number(e.target.value) })
                  }
                  disabled={!isOwner}
                />
              </label>
              <label style={{ flex: 1 }}>
                Target Preview Size (KB)
                <input
                  type="number"
                  className="input"
                  value={studio.previewTargetKb || 350}
                  onChange={(e) =>
                    setStudio({ ...studio, previewTargetKb: Number(e.target.value) })
                  }
                  disabled={!isOwner}
                />
              </label>
            </div>
            <label>
              Data Retention Policy (days before auto-archive)
              <input
                type="number"
                className="input"
                value={studio.retentionDays || 180}
                onChange={(e) =>
                  setStudio({ ...studio, retentionDays: Number(e.target.value) })
                }
                disabled={!isOwner}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={!isOwner}>
              Save Studio Settings
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

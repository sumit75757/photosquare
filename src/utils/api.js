let activeActor = {
  id: 'owner-1',
  name: 'Sumit (Owner)',
  role: 'owner',
};

export function setActiveAdminActor(actor) {
  if (actor) {
    activeActor = {
      id: actor.id || 'owner-1',
      name: actor.name || 'Sumit (Owner)',
      role: actor.role || 'owner',
    };
  }
}

export function getActiveAdminActor() {
  return activeActor;
}

function adminHeaders(extra = {}) {
  return {
    'x-admin-id': activeActor.id,
    'x-admin-name': activeActor.name,
    'x-admin-role': activeActor.role,
    ...extra,
  };
}

export async function apiRequest(path, options = {}) {
  const isFormData = options.body instanceof FormData;
  const headers = adminHeaders(
    isFormData ? options.headers || {} : { 'Content-Type': 'application/json', ...(options.headers || {}) }
  );

  const res = await fetch(`/api${path}`, {
    ...options,
    headers,
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Request failed (${res.status})`);
  }
  return res.json();
}

export function subscribeRealtime(onEvent) {
  const es = new EventSource('/api/stream');
  es.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data);
      onEvent(data);
    } catch {
      // ignore keepalive/parse errors
    }
  };
  return () => es.close();
}

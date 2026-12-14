import { createClient } from 'npm:@supabase/supabase-js@2.111.0';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || Deno.env.get('SUPABASE_SERVICE_KEY')!;
const ADMIN_ID = 'f5de4699-d26e-4b10-9c75-fea1dcb44c52';
const BUCKET_PENDING = 'postcards-pending';
const BUCKET_PUBLISHED = 'postcards-published';
const HASH_SECRET = SERVICE_KEY;
const service = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const permittedOrigins = new Set([
  'https://deotraepoca.com',
  'https://www.deotraepoca.com',
  'https://srvegaa.github.io',
  'http://localhost:5173',
  'http://127.0.0.1:5500'
]);

function headersFor(origin: string | null): HeadersInit {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'Vary': 'Origin'
  };
  if (origin && (permittedOrigins.has(origin) || origin.endsWith('.github.io'))) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function respond(body: unknown, status = 200, origin: string | null = null) {
  return new Response(JSON.stringify(body), { status, headers: headersFor(origin) });
}

async function digest(value: string): Promise<string> {
  const data = new TextEncoder().encode(`${HASH_SECRET}\0${value}`);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function remoteIp(req: Request): string {
  return req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
}

function cleanVisitorToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 16 || value.length > 128 || !/^[a-zA-Z0-9-]+$/.test(value)) {
    throw new Error('No pudimos validar esta visita. Actualizá la página e intentá de nuevo.');
  }
  return value;
}

async function rateLimit(value: string, action: string, maximum: number, seconds: number) {
  const key = await digest(value);
  const { data, error } = await service.rpc('consume_postcard_rate_limit', {
    p_bucket_key: key,
    p_action: action,
    p_max_requests: maximum,
    p_window_seconds: seconds
  });
  if (error) throw new Error('No pudimos validar el envío. Probá nuevamente en unos minutos.');
  if (data !== true) throw new Error(action === 'submit' ? 'Ya recibimos varios envíos desde esta conexión. Probá de nuevo más tarde.' : 'Esperá un momento antes de volver a reaccionar.');
}

function matchesImage(bytes: Uint8Array, type: string): boolean {
  if (type === 'image/jpeg') return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === 'image/png') return bytes.length > 8 && [137,80,78,71,13,10,26,10].every((value, index) => bytes[index] === value);
  if (type === 'image/webp') return bytes.length > 12 && String.fromCharCode(...bytes.slice(0,4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8,12)) === 'WEBP';
  return false;
}

function getAccessToken(req: Request): string | null {
  const value = req.headers.get('authorization') || '';
  return value.match(/^Bearer\s+(.+)$/i)?.[1] || null;
}

async function requireAdmin(req: Request): Promise<void> {
  const token = getAccessToken(req);
  if (!token) throw new Error('Iniciá sesión como administrador.');
  const authClient = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await authClient.auth.getUser(token);
  if (error || data.user?.id !== ADMIN_ID) throw new Error('No tenés permiso para administrar postales.');
}

async function submitPostcard(req: Request, form: FormData) {
  const name = String(form.get('name') || '').trim();
  const description = String(form.get('description') || '').trim();
  const yearText = String(form.get('year') || '').trim();
  const consent = String(form.get('consent') || '') === 'true';
  const visitor = cleanVisitorToken(form.get('visitorToken'));
  const elapsedMs = Number(form.get('elapsedMs') || 0);
  const images = form.getAll('image');

  if (String(form.get('website') || '').trim()) throw new Error('No pudimos recibir este envío.');
  if (elapsedMs < 2500) throw new Error('Esperá un momento y volvé a enviar la postal.');
  if (!consent) throw new Error('Confirmá que tenés permiso para compartir las fotos.');
  if (!name || name.length > 60 || !description || description.length > 300) throw new Error('Revisá el nombre y la descripción.');
  const year = yearText ? Number(yearText) : null;
  if (yearText && (!Number.isInteger(year) || year! < 1900 || year! > 2100)) throw new Error('Escribí un año válido o dejalo vacío.');
  if (images.length < 1 || images.length > 3) throw new Error('Elegí de una a tres fotos por postal.');
  const validated: { buffer: ArrayBuffer; type: string }[] = [];
  for (const image of images) {
    if (!(image instanceof File)) throw new Error('Elegí archivos de imagen.');
    if (image.size < 16 || image.size > 4 * 1024 * 1024) throw new Error('Cada foto optimizada debe pesar hasta 4 MB.');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(image.type)) throw new Error('Cada foto debe ser una imagen JPG, PNG o WebP válida.');
    const buffer = await image.arrayBuffer();
    if (!matchesImage(new Uint8Array(buffer), image.type)) throw new Error('El contenido de una foto no coincide con el formato declarado.');
    validated.push({ buffer, type: image.type });
  }

  const ip = remoteIp(req);
  const ipIdentity = ip === 'unknown' ? `visitor:${visitor}` : `ip:${ip}`;
  await rateLimit(ipIdentity, 'submit', 5, 60 * 60);
  await rateLimit(`visitor:${visitor}`, 'submit-visitor', 3, 60 * 60);

  const paths: string[] = [];
  try {
    for (const { buffer, type } of validated) {
      const path = `incoming/${crypto.randomUUID()}.${type.split('/')[1]}`;
      paths.push(path);
      const { error } = await service.storage.from(BUCKET_PENDING).upload(path, buffer, {
        contentType: type, cacheControl: '3600', upsert: false
      });
      if (error) throw new Error('No pudimos guardar las fotos. Probá nuevamente.');
    }
  } catch (error) {
    await removePhotos(BUCKET_PENDING, paths);
    throw error;
  }

  const { data, error } = await service.from('postcards').insert({
    display_name: name,
    description,
    approximate_year: year,
    image_path: paths[0],
    extra_image_paths: paths.slice(1),
    consent: true,
    status: 'pending'
  }).select('id').single();
  if (error) {
    if (error.code) await removePhotos(BUCKET_PENDING, paths);
    throw new Error('No pudimos registrar el recuerdo. Probá nuevamente.');
  }
  return { ok: true, id: data.id };
}

async function handleReactionState(body: Record<string, unknown>, req: Request) {
  const visitor = cleanVisitorToken(body.visitorToken);
  if (!Array.isArray(body.ids) || body.ids.length > 100) throw new Error('No pudimos consultar las reacciones.');
  const ids = body.ids.filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id));
  const visitorHash = await digest(`visitor:${visitor}`);
  const { data, error } = await service.rpc('postcard_reaction_states', {
    p_postcard_ids: ids,
    p_visitor_hash: visitorHash
  });
  if (error) throw new Error('No pudimos consultar las reacciones.');
  return { ok: true, reactedIds: (data || []).map((row: { postcard_id: string }) => row.postcard_id) };
}

async function handleToggle(body: Record<string, unknown>, req: Request) {
  const visitor = cleanVisitorToken(body.visitorToken);
  if (typeof body.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.id)) throw new Error('Postal no disponible.');
  const ip = remoteIp(req);
  const ipIdentity = ip === 'unknown' ? `visitor:${visitor}` : `ip:${ip}`;
  await rateLimit(ipIdentity, 'reaction', 40, 60 * 60);
  const visitorHash = await digest(`visitor:${visitor}`);
  const { data: reacted, error: toggleError } = await service.rpc('toggle_postcard_reaction', {
    p_postcard_id: body.id,
    p_visitor_hash: visitorHash
  });
  if (toggleError) throw new Error('Postal no disponible.');
  const { data, error } = await service.from('postcards').select('reaction_count').eq('id', body.id).single();
  if (error) throw new Error('No pudimos actualizar la reacción.');
  return { ok: true, reacted: Boolean(reacted), reaction_count: data.reaction_count };
}

async function removePhotos(bucket: string, paths: string[]): Promise<boolean> {
  if (!paths.length) return true;
  const storage = service.storage.from(bucket);
  const first = await storage.remove(paths);
  if (!first.error) return true;
  const retry = await storage.remove(paths);
  if (retry.error) console.error('No se pudieron eliminar fotos de Storage', bucket, paths, retry.error.message);
  return !retry.error;
}

async function removePostcardPhotos(pending: string[], published: string[]) {
  const results = await Promise.all([removePhotos(BUCKET_PENDING, pending), removePhotos(BUCKET_PUBLISHED, published)]);
  return results.every(Boolean)
    ? { ok: true }
    : { ok: true, warning: 'Se actualizó la postal, pero quedaron fotos por retirar del almacenamiento.' };
}

async function adminAction(body: Record<string, unknown>, req: Request) {
  await requireAdmin(req);
  const action = String(body.action || '');
  const id = String(body.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Postal no disponible.');

  const { data: postcard, error: readError } = await service.from('postcards').select('*').eq('id', id).maybeSingle();
  if (readError || !postcard) throw new Error('No encontramos esa postal.');

  const pending: string[] = [postcard.image_path, ...postcard.extra_image_paths];
  const published: string[] = postcard.published_image_path
    ? [postcard.published_image_path, ...postcard.extra_published_image_paths]
    : [];
  const now = new Date().toISOString();

  // Prevent two moderators from overwriting a newer approval or photo removal.
  const matchVersion = (query: ReturnType<ReturnType<typeof service.from>['update']>) => {
    const row = query.eq('id', id).eq('status', postcard.status);
    return postcard.reviewed_at === null ? row.is('reviewed_at', null) : row.eq('reviewed_at', postcard.reviewed_at);
  };

  if (action === 'approve') {
    if (postcard.status === 'approved') return { ok: true };
    const targets: string[] = [];
    const folder = `approved/${id}/${crypto.randomUUID()}`;
    for (const [index, path] of pending.entries()) {
      const target = `${folder}/${index + 1}.${path.split('.').pop() || 'jpg'}`;
      targets.push(target);
      const { error } = await service.storage.from(BUCKET_PENDING).copy(path, target, { destinationBucket: BUCKET_PUBLISHED });
      if (error) {
        await removePhotos(BUCKET_PUBLISHED, targets);
        throw new Error('No pudimos publicar todas las fotos. Probá nuevamente.');
      }
    }
    const { data, error } = await matchVersion(service.from('postcards').update({
      status: 'approved',
      published_image_path: targets[0],
      extra_published_image_paths: targets.slice(1),
      reviewed_at: now,
      published_at: now
    })).select('id').maybeSingle();
    if (error || !data) {
      if (!error || error.code) await removePhotos(BUCKET_PUBLISHED, targets);
      throw new Error('No pudimos publicar la postal. Actualizá el panel e intentá de nuevo.');
    }
    return { ok: true };
  }

  if (action === 'reject') {
    if (postcard.status === 'rejected') return { ok: true };
    for (const [index, path] of published.entries()) {
      // Older approvals removed the private copy. Restore it before withdrawing the public one.
      const { error } = await service.storage.from(BUCKET_PUBLISHED).copy(path, pending[index], { destinationBucket: BUCKET_PENDING });
      if (error && !/already exists|duplicate/i.test(error.message)) throw new Error('No pudimos conservar la copia privada de una foto.');
    }
    const { data, error } = await matchVersion(service.from('postcards').update({
      status: 'rejected', published_image_path: null, extra_published_image_paths: [], reviewed_at: now, published_at: null
    })).select('id').maybeSingle();
    if (error || !data) throw new Error('No pudimos rechazar la postal. Actualizá el panel e intentá de nuevo.');
    return removePostcardPhotos([], published);
  }

  if (action === 'delete') {
    const { data, error } = await matchVersion(service.from('postcards').delete()).select('id').maybeSingle();
    if (error || !data) throw new Error('No pudimos eliminar la postal. Actualizá el panel e intentá de nuevo.');
    return removePostcardPhotos(pending, published);
  }

  if (action === 'delete-photo') {
    const paths = published.length ? published : pending;
    const index = paths.findIndex(path => path === body.path);
    if (index === -1) throw new Error('La foto ya no está en esta postal. Actualizá el panel.');
    if (paths.length === 1) throw new Error('Para eliminar la última foto, eliminá la postal completa.');
    const removedPending = pending.splice(index, 1);
    const removedPublished = published.length ? published.splice(index, 1) : [];
    const { data, error } = await matchVersion(service.from('postcards').update({
      image_path: pending[0],
      extra_image_paths: pending.slice(1),
      published_image_path: published[0] ?? null,
      extra_published_image_paths: published.slice(1),
      reviewed_at: now
    })).select('id').maybeSingle();
    if (error || !data) throw new Error('No pudimos quitar la foto. Actualizá el panel e intentá de nuevo.');
    return removePostcardPhotos(removedPending, removedPublished);
  }

  if (action === 'edit') {
    const description = String(body.description || '').trim();
    const displayName = String(body.display_name || '').trim();
    const yearValue = body.approximate_year === '' || body.approximate_year === null ? null : Number(body.approximate_year);
    if (!description || description.length > 300 || !displayName || displayName.length > 60) throw new Error('Revisá la descripción y el nombre.');
    if (yearValue !== null && (!Number.isInteger(yearValue) || yearValue < 1900 || yearValue > 2100)) throw new Error('El año no es válido.');
    const { error } = await service.from('postcards').update({ description, display_name: displayName, approximate_year: yearValue }).eq('id', id);
    if (error) throw new Error('No pudimos guardar los cambios.');
    return { ok: true };
  }
  throw new Error('Acción administrativa no disponible.');
}

Deno.serve(async req => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response('ok', { headers: headersFor(origin) });
  if (req.method !== 'POST') return respond({ ok: false, error: 'Método no permitido.' }, 405, origin);
  const contentLength = Number(req.headers.get('content-length') || 0);
  if (contentLength > 12 * 1024 * 1024 + 64 * 1024) return respond({ ok: false, error: 'El envío supera el tamaño permitido.' }, 413, origin);
  try {
    const contentType = req.headers.get('content-type') || '';
    if (contentType.includes('multipart/form-data')) {
      const form = await req.formData();
      if (String(form.get('action') || '') !== 'submit') return respond({ ok: false, error: 'Solicitud no válida.' }, 400, origin);
      return respond(await submitPostcard(req, form), 200, origin);
    }
    const body = await req.json() as Record<string, unknown>;
    if (body.action === 'toggle') return respond(await handleToggle(body, req), 200, origin);
    if (body.action === 'reaction-state') return respond(await handleReactionState(body, req), 200, origin);
    if (body.action === 'approve' || body.action === 'reject' || body.action === 'delete' || body.action === 'delete-photo' || body.action === 'edit') {
      return respond(await adminAction(body, req), 200, origin);
    }
    return respond({ ok: false, error: 'Acción no disponible.' }, 400, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Ocurrió un error.';
    const status = message.includes('Iniciá sesión') || message.includes('permiso') ? 403 : message.includes('varios envíos') || message.includes('Esperá un momento antes') ? 429 : 400;
    return respond({ ok: false, error: message }, status, origin);
  }
});

// AI-slop gate for the Posting Calendar. Two checks on every image/video:
//   1. File metadata — the file itself declares it was made by generative AI
//      (IPTC "trainedAlgorithmicMedia", which C2PA manifests also carry).
//   2. Visual score 0-100 — from the Sightengine AI-image detector when the
//      SIGHTENGINE_USER / SIGHTENGINE_SECRET secrets are set, otherwise a much
//      weaker vision-model guess. Neither is proof; a reviewer can override.
// Videos get check 1 only.

export const AI_FLAG_THRESHOLD = 50;

const AI_MARKER = /trainedAlgorithmicMedia/i; // also matches compositeWith...
const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 256 * 1024;

// Fallback only, used when no detector is configured. A general vision model is
// weak at this, so its result is labelled "basic" wherever it is shown.
const PROMPT = `You are checking whether an ad image was generated or composited with AI.
Current image generators often leave no obvious flaws, so a clean, polished look is not evidence of a real photo.
First inspect and write down what you see: small text, hands and jewellery, straps and edges where objects meet,
shadows and ground contact, relative scale, skin and fabric texture, backgrounds.
Then give the probability from 0 to 100 that generative AI made or changed the picture itself
(text, logos and price badges laid on top do not count). Use the whole range and do not default to a low number.
Respond as JSON in this order: {"reasons": "<one or two sentences of what you saw>", "score": <integer 0-100>}`;

async function readRange(token, id, range) {
  let res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, {
    headers: { Authorization: 'Bearer ' + token, Range: `bytes=${range}` },
  });
  // The Google token may lack the Drive scope. Media must be public for the
  // posting bot anyway, so fall back to the same public link it downloads.
  if (!res.ok) {
    res = await fetch(`https://drive.google.com/uc?export=download&id=${id}`, {
      headers: { Range: `bytes=${range}` },
    });
  }
  // An HTML reply is a sign-in or warning page, not the file.
  if (!res.ok || /text\/html/.test(res.headers.get('content-type') || '')) {
    throw new Error('Could not read the media file from Drive. Check it is shared with anyone who has the link');
  }
  return new TextDecoder('latin1').decode(await res.arrayBuffer());
}

async function declaresAi(token, id) {
  if (AI_MARKER.test(await readRange(token, id, `0-${HEAD_BYTES - 1}`))) return true;
  return AI_MARKER.test(await readRange(token, id, `-${TAIL_BYTES}`)); // video metadata often sits at the end
}

async function visualScore(env, imageUrl) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || 'gpt-4o',
      messages: [{ role: 'user', content: [
        { type: 'text', text: PROMPT },
        { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } },
      ] }],
      response_format: { type: 'json_object' },
      temperature: 0,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || 'Vision model request failed');
  const out = JSON.parse(body.choices?.[0]?.message?.content || '{}');
  const score = Number(out.score);
  if (!Number.isFinite(score)) throw new Error('Vision model returned no score');
  return { score: Math.max(0, Math.min(100, Math.round(score))), reasons: String(out.reasons || ''), basic: true };
}

async function detectorScore(env, imageUrl) {
  const image = await fetch(imageUrl);
  if (!image.ok || /text\/html/.test(image.headers.get('content-type') || '')) {
    throw new Error('Could not read the image. Check it is shared with anyone who has the link');
  }
  const form = new FormData();
  form.set('media', await image.blob(), 'image.jpg');
  form.set('models', 'genai');
  form.set('api_user', env.SIGHTENGINE_USER);
  form.set('api_secret', env.SIGHTENGINE_SECRET);
  const res = await fetch('https://api.sightengine.com/1.0/check.json', { method: 'POST', body: form });
  const body = await res.json();
  const p = body.type?.ai_generated;
  if (body.status !== 'success' || typeof p !== 'number') {
    throw new Error(`AI detector: ${body.error?.message || 'no score returned'}`);
  }
  const score = Math.round(p * 100);
  return { score, reasons: `The detector puts the chance of AI at ${score}%.` };
}

const driveId = url => (String(url).match(/\/file\/d\/([\w-]+)/) || String(url).match(/[?&]id=([\w-]+)/) || [])[1];

// urls: the media that will actually be posted. Returns the worst result across
// them. Throws when a check could not run, so nothing passes unchecked.
export async function checkMedia(env, token, urls, isVideo) {
  const results = await Promise.all(urls.map(async url => {
    const id = driveId(url);
    if (id && await declaresAi(token, id)) {
      return { score: 100, reasons: 'The file is labelled as made with generative AI.' };
    }
    if (isVideo) return { score: 0, reasons: '' };
    const imageUrl = id ? `https://drive.google.com/thumbnail?id=${id}&sz=w1600` : url;
    if (env.SIGHTENGINE_USER && env.SIGHTENGINE_SECRET) return detectorScore(env, imageUrl);
    if (!env.OPENAI_API_KEY) throw new Error('No AI detector or OpenAI key is configured');
    return visualScore(env, imageUrl);
  }));
  const worst = results.reduce((a, b) => (b.score > a.score ? b : a), { score: 0, reasons: '' });
  return { ...worst, flagged: worst.score >= AI_FLAG_THRESHOLD };
}

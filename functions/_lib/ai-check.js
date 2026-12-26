// AI-slop gate for the Posting Calendar. Two checks on every image/video:
//   1. File metadata — the file itself declares it was made by generative AI
//      (IPTC "trainedAlgorithmicMedia", which C2PA manifests also carry).
//   2. Visual score — a vision model rates 0-100 how AI-generated an image
//      looks. This is a judgement, not proof; a reviewer can override it.
// Videos get check 1 only.

export const AI_FLAG_THRESHOLD = 50;

const AI_MARKER = /trainedAlgorithmicMedia/i; // also matches compositeWith...
const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 256 * 1024;

const PROMPT = `You review ad creatives for a Sri Lankan online shop before they are published.
Rate how much this image looks AI-generated ("AI slop"), from 0 to 100.
Signs: waxy or plastic surfaces, impossible lighting or reflections, malformed hands, faces or objects,
garbled or nonsense text, melted details, objects merging, an over-smooth synthetic look.
Be strict with photorealistic ads, especially ones with people. Look closely for: skin, hair or fabric that is
too smooth or too perfect; studio lighting on an everyday street scene; a person or product whose shadow,
contact with the ground or scale does not fit the scene; small text (on clothing, labels, signs) that is
not real words; jewellery, fingers or straps that bend or merge oddly. A polished image with several of
these should score 50 or more even if nothing is obviously broken.
A real photograph with normal retouching, a flat graphic design, or text overlaid on a real photo is NOT AI-generated.
Respond as JSON: {"score": <integer 0-100>, "reasons": "<one short sentence naming what you saw>"}`;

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
        { type: 'image_url', image_url: { url: imageUrl } },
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
  return { score: Math.max(0, Math.min(100, Math.round(score))), reasons: String(out.reasons || '') };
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
    if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY secret is missing');
    return visualScore(env, id ? `https://drive.google.com/thumbnail?id=${id}&sz=w1000` : url);
  }));
  const worst = results.reduce((a, b) => (b.score > a.score ? b : a), { score: 0, reasons: '' });
  return { ...worst, flagged: worst.score >= AI_FLAG_THRESHOLD };
}

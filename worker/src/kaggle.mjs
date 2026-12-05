// Dream API: Kaggle calls that start the GPU runner kernel and read its state.

import RUNNER from './runner_kernel.py';

const API = 'https://api.kaggle.com/v1/kernels.KernelsApiService/';

async function kaggle(env, method, body) {
  const res = await fetch(API + method, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.KAGGLE_API_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const txt = await res.text();
  let data = {};
  try { data = JSON.parse(txt); } catch (e) { data = {}; }
  if (!res.ok || (data.code && data.code >= 400)) {
    throw Object.assign(new Error(`Kaggle ${method} ${res.status}: ${txt.slice(0, 240)}`), { status: res.status });
  }
  return data;
}

export const hasKaggle = (env) => Boolean(env.KAGGLE_API_TOKEN);

export async function pushRunner(env, token) {
  const sources = String(env.KAGGLE_WEIGHTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const text = RUNNER.replaceAll('__DREAM_API__', env.PUBLIC_API).replaceAll('__RUNNER_TOKEN__', token);
  const r = await kaggle(env, 'SaveKernel', {
    slug: `${env.KAGGLE_USER}/${env.KAGGLE_KERNEL}`,
    newTitle: env.KAGGLE_KERNEL.replaceAll('-', ' '),
    text,
    language: 'python',
    kernelType: 'script',
    isPrivate: true,
    enableGpu: true,
    enableTpu: false,
    enableInternet: true,
    datasetDataSources: [],
    competitionDataSources: [],
    kernelDataSources: sources,
    modelDataSources: [],
    categoryIds: [],
    machineShape: 'NvidiaTeslaT4',
  });
  if (r.error) throw new Error(`Kaggle push: ${r.error}`);
  return r;
}

export async function runnerStatus(env) {
  try {
    const r = await kaggle(env, 'GetKernelSessionStatus', { userName: env.KAGGLE_USER, kernelSlug: env.KAGGLE_KERNEL });
    return String(r.status || 'QUEUED');
  } catch (e) {
    if (e.status === 404 || e.status === 403) return 'NONE';
    return 'UNKNOWN';
  }
}

export async function gpuQuota(env) {
  try {
    const r = await kaggle(env, 'GetAcceleratorQuotaStatistics', {});
    const g = r.gpuQuota || {};
    const sec = (v) => parseFloat(String(v || '0'));
    return { used: sec(g.timeUsed), total: sec(g.totalTimeAllowed), refresh: r.quotaRefreshTime || null };
  } catch (e) {
    return null;
  }
}

// Dream: where the API lives. Local pages talk to the local Worker unless ?api= or localStorage says otherwise.

const local = ['localhost', '127.0.0.1'].includes(location.hostname);
const asked = new URLSearchParams(location.search).get('api');
if (asked && local) localStorage.setItem('dream.api', asked);

export const API = local ? (localStorage.getItem('dream.api') || 'http://localhost:8989') : 'https://dream-api.kalakasanyt.workers.dev';

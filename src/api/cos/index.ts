import type { CosPresignedDownload } from './types';
import { getRequestUserId, request } from '@/utils/request';

export function batchPresignCosDownloads(objectKeys: string[]) {
  return request.post<(CosPresignedDownload | null)[]>(
    '/tools/cos/presigned/download/batch',
    JSON.stringify(objectKeys),
    { headers: { 'Content-Type': 'application/json', 'X-User-Id': getRequestUserId() } },
  ).json();
}

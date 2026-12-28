import { callApi } from '@/features/builder/api';

/** Ссылки на отзывы (`/api/reviews`, docs/SKILLS_V4.md, 2.5): только пока умения открыты. */
export const REVIEW_LINKS_MAX = 3;

export const reviewsApi = {
  links: () => callApi<{ links: string[] }>('/reviews'),
  save: (links: string[]) =>
    callApi<{ links: string[] }>('/reviews', { method: 'PUT', body: JSON.stringify({ links }) }),
};

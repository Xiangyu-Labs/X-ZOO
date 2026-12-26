import { z } from 'zod';
import { id, instant, money } from '../_conventions/common';
export const pointCost = z.number().int().min(1).max(1000000);
export const pointOffer = z.object({
  templateId: id,
  name: z.string(),
  discountAmount: money,
  minSpend: money,
  cost: pointCost,
  available: z.boolean(),
});
export const pointWallet = z.object({
  balance: z.number().int(),
  signed: z.boolean(),
  offers: z.array(pointOffer),
  entries: z.array(
    z.object({
      id,
      label: z.string(),
      delta: z.number().int(),
      createdAt: instant,
      returnable: z.boolean(),
    }),
  ),
});

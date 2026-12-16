import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { SmsEventListener } from '../sms/sms-event.listener';
import { CreateRecoveryOrderDto } from './dto/create-recovery-order.dto';
import { RecoveryService } from './recovery.service';

// The order SMS goes out on creation, so delivery must already be in the total.
const dto = {
  recipientName: 'A', phone: '8801711111111', addressLine: 'x', district: 'Dhaka', area: 'Dhanmondi',
  items: [{ productId: 5, variantId: 9, quantity: 4, unitPrice: 700 }],
  shippingAmount: 125,
};

function make() {
  const created: { data?: Record<string, any> } = {};
  const sent: Record<string, string>[] = [];
  const prisma = {
    client: {
      incompleteOrder: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 1, recovered: false, customerId: null,
          cart: [{ productId: 5, variantId: 9, name: 'Jober Atta', quantity: 1, unitPrice: '650' }],
        }),
        update: jest.fn(),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([
          { id: 5, slug: 'jober-atta', sku: null, productType: 'PHYSICAL', translations: [], variants: [{ id: 9, sku: 'ATTA-2KG' }] },
        ]),
      },
      order: {
        create: jest.fn(async (a) => ((created.data = a.data), { id: 77, ...a.data })),
        findUnique: jest.fn(async () => ({ ...created.data, addresses: [{ phone: dto.phone }], customer: null })),
      },
    },
  };
  const sms = { sendTemplate: jest.fn(async (_k, _p, _l, params) => sent.push(params)) };
  const listener = new SmsEventListener(sms as never, prisma as never);
  const pending: Promise<unknown>[] = [];
  const events = { emit: (_: string, e: never) => pending.push(listener.onOrderCreated(e)) };
  const skip = { skipRemaining: jest.fn() };
  const downloads = { createForOrder: jest.fn() };
  const svc = new (RecoveryService as unknown as new (...a: unknown[]) => RecoveryService)(
    prisma, null, null, skip, null, downloads, null, null, null, null, null, events,
  );
  return { svc, created, sent, pending };
}

describe('RecoveryService.createOrderFromIncomplete', () => {
  it('uses the edited cart and puts delivery in the total, the COD and the SMS', async () => {
    const { svc, created, sent, pending } = make();
    await svc.createOrderFromIncomplete(1, dto as never);
    await Promise.all(pending);
    const d = created.data!;
    expect(String(d.subTotal)).toBe('2800');
    expect(String(d.shippingAmount)).toBe('125');
    expect(String(d.totalAmount)).toBe('2925');
    expect(String(d.payments.create.amount)).toBe('2925');
    expect(d.items.create[0]).toMatchObject({ quantity: 4, skuSnapshot: 'ATTA-2KG', productNameSnapshot: 'Jober Atta' });
    expect(sent).toHaveLength(1);
    expect(sent[0].amount).toBe('2925');
  });

  it('refuses an order with no delivery charge, or an empty cart; 0 is fine', () => {
    const errors = (o: object) => validateSync(plainToInstance(CreateRecoveryOrderDto, o)).map((e) => e.property);
    expect(errors({ ...dto, shippingAmount: undefined })).toEqual(['shippingAmount']);
    expect(errors({ ...dto, items: [] })).toEqual(['items']);
    expect(errors({ ...dto, shippingAmount: 0 })).toEqual([]);
  });
});

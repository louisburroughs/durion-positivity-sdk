import { SeederRandom } from '@durion-sdk/seeder';
import {
  CancelAppointmentRequestCancellationReasonEnum,
  RescheduleAppointmentRequestReasonEnum,
} from '@durion-sdk/shop-manager';
import {
  createPersonAccount,
  createVehicle,
  readString,
  seedFromRunId,
  type BuilderContext,
} from '../harness/builders';
import { call, expectHttpError, formatError, isHttpStatus, retryWhileReplicating } from '../harness/http';
import { ItestConfig } from '../harness/ItestConfig';
import { loadContext, type ItestContext } from '../harness/ItestContext';
import { Personas, type DomainClients } from '../harness/personas';

/**
 * Role mode is decided while Jest collects this file, long before any
 * beforeAll runs, so it comes from the environment rather than from the
 * Personas instance the tests use.
 */
const ROLE_MODE = ItestConfig.fromEnv().mode === 'role';
const itInRoleMode = ROLE_MODE ? it : it.skip;

/**
 * Suite A — appointments, and the appointment → estimate bridge.
 *
 * Windows are real near-future times: valid against a normal clock, and no step
 * waits for one to arrive. Slots are chosen from the coming months rather than
 * from tomorrow, and a slot already taken is simply retried elsewhere - every
 * appointment any previous run booked is still on the shared environment, and
 * the backend refuses a double-booking.
 */
describe('Suite A — appointments', () => {
  let context: ItestContext;
  let personas: Personas;
  let ctx: BuilderContext;
  let advisor: DomainClients;
  let admin: DomainClients;
  let tech: DomainClients;
  /** The peer-shop technician (tech3, CLT-MAIN-001): its shop_floor scope does not reach the suite site. tech (CORP-HQ-001) cannot stand in: HQ is the root of the location tree, so its scope reaches every shop. */
  let otherTech: DomainClients;
  let customer: { partyId: string; fullName: string };
  let vehicleId: string;
  let serviceRequestIds: string[];

  const SLOT_CONFLICT = 'already booked';

  /**
   * The UTC hours a booking may start in, chosen to sit inside every alpha site's
   * opening hours whatever the season.
   *
   * The backend judges a booking in the facility's own zone and refuses one
   * outside its hours as a HARD, non-overridable `OUTSIDE_OPERATING_HOURS`. The
   * hours cannot be read back — `LocationResponseDTO` carries none — and the site
   * carries whichever calendar was published to it last:
   *
   *   - the alpha seed (`scripts/fixtures/seed/alpha/location/operating-hours.csv`):
   *     America/New_York, Monday to Friday from 07:00 or 07:30 to 18:00 local,
   *     i.e. from 11:30 (EDT) or 12:30 (EST) to 22:00 or 23:00 UTC;
   *   - the accelerated suite's own (acceleratedGlobalSetup `publishCalendar`):
   *     08:00–18:00 UTC on weekdays, with holiday closures.
   *
   * A weekday start at 13:00–15:00 UTC, and A3's moves up to a 17:00 start, end
   * by 18:00 UTC and so sit inside both. A holiday cannot be predicted from here,
   * so `bookAppointment` retries a date the backend reports closed.
   */
  const FIRST_START_HOUR_UTC = 13;
  const LAST_START_HOUR_UTC = 15;
  /** The latest a moved booking may start: A3 stops rather than leave the open day. */
  const LATEST_MOVED_START_HOUR_UTC = 17;
  /**
   * Refusals about the slot rather than the request: taken, or on a day or at an
   * hour the site does not open. Each is answered by trying another slot.
   */
  const SLOT_REFUSALS = [SLOT_CONFLICT, 'FACILITY_CLOSED', 'OUTSIDE_OPERATING_HOURS'];

  /**
   * A one-hour-aligned window on a random weekday in the coming months, inside
   * the opening hours above.
   *
   * Random rather than fixed: the backend refuses a double-booking, and every
   * appointment any previous run booked is still on this environment, so no
   * fixed slot stays free. The spread lowers the odds of a clash but cannot
   * remove them — `bookAppointment` is what handles one, by trying another.
   */
  const window = (durationMinutes: number) => {
    const start = new Date();
    do {
      start.setTime(Date.now());
      start.setUTCDate(start.getUTCDate() + 1 + Math.floor(Math.random() * 139));
    } while (start.getUTCDay() === 0 || start.getUTCDay() === 6);
    const hours = LAST_START_HOUR_UTC - FIRST_START_HOUR_UTC + 1;
    start.setUTCHours(FIRST_START_HOUR_UTC + Math.floor(Math.random() * hours), 0, 0, 0);
    const end = new Date(start.getTime() + durationMinutes * 60_000);
    return { startAt: start, endAt: end };
  };

  const isSlotConflict = async (error: unknown): Promise<boolean> =>
    isHttpStatus(error, 400) && (await formatError(error)).includes(SLOT_CONFLICT);

  /**
   * Books an appointment into a free slot.
   *
   * Two conditions are tolerated, for different reasons. The CRM replica
   * pos-shop-manager validates against is fed over customer.events.v1 /
   * vehicle.events.v1, and this suite creates its customer and vehicle moments
   * earlier, so the first attempts can legitimately answer CUSTOMER_NOT_FOUND.
   * And the chosen slot may already be taken by a previous run, which is a
   * refusal about the *slot* rather than the request - so it is answered by
   * trying a different one rather than by failing.
   */
  const bookAppointment = async (as: DomainClients) => {
    for (let attempt = 1; ; attempt += 1) {
      const { startAt, endAt } = window(60);
      try {
        return await retryWhileReplicating(
          () =>
            as.shopManager.appointmentsApi.createAppointment({
              appointmentCreateRequest: {
                crmCustomerId: customer.partyId,
                crmVehicleId: vehicleId,
                locationId: context.referenceCache.locationId,
                startAt,
                endAt,
                serviceRequestIds,
              },
            }),
          {
            markers: ['CUSTOMER_NOT_FOUND', 'VEHICLE_NOT_FOUND'],
            description: `booking an appointment for party ${customer.partyId}`,
            timeoutMs: 60_000,
          },
        );
      } catch (error) {
        // retryWhileReplicating wraps the failure, so the conflict is matched on
        // the message it carries rather than on the original error object.
        const message = error instanceof Error ? error.message : await formatError(error);
        const refusal = SLOT_REFUSALS.find((marker) => message.includes(marker));
        if (!refusal || attempt >= 10) {
          throw error;
        }
        console.log(`[A] slot refused (${refusal}) on attempt ${attempt}; trying another`);
      }
    }
  };

  beforeAll(async () => {
    context = loadContext();
    personas = new Personas(ItestConfig.fromEnv());
    await personas.login();
    advisor = personas.as('advisor');
    admin = personas.as('admin');
    tech = personas.as('tech2');
    otherTech = personas.as('tech3');
    ctx = {
      runId: context.runId,
      // Seeded per suite, not per run: a shared seed makes every suite generate
      // the same VIN, and VINs are globally unique across active vehicles.
      random: new SeederRandom(seedFromRunId(`${context.runId}:a-appointments`)),
      refs: context.referenceCache,
    };

    // The advisor owns the customer (crm:party:create); vehicle registration stays
    // with the admin (full_access) login, so the fixture is split across two personas.
    customer = await createPersonAccount(advisor, ctx);
    vehicleId = await createVehicle(admin, ctx, customer.partyId);
    serviceRequestIds = context.referenceCache.serviceEntityIds.slice(0, 2);
  }, 180_000);

  beforeEach(async () => {
    await personas.refreshIfNeeded();
  });

  describe('A1 — book an appointment', () => {
    let appointmentId: string;
    let booked: Awaited<ReturnType<typeof bookAppointment>>;

    it('creates the appointment and echoes what was booked', async () => {
      booked = await bookAppointment(advisor);
      appointmentId = booked.appointmentId;

      expect(appointmentId).toBeTruthy();
      expect(booked.crmCustomerId).toBe(customer.partyId);
      expect(booked.crmVehicleId).toBe(vehicleId);
      expect(booked.locationId).toBe(context.referenceCache.locationId);
      expect(booked.serviceRequestIds ?? []).toEqual(expect.arrayContaining(serviceRequestIds));
    });

    it('starts in a live status rather than a cancelled one', () => {
      // The initial status is the backend's to choose; what the test pins is
      // that a freshly booked appointment is not already cancelled.
      expect(booked.status).toBeTruthy();
      expect(booked.status.toUpperCase()).not.toContain('CANCEL');
      console.log(`[A1] initial appointment status = ${booked.status}`);
    });

    it('A2 — fetches by id and round-trips the schedule window', async () => {
      const fetched = await call('getAppointmentById', () =>
        advisor.shopManager.appointmentsApi.getAppointmentById({ appointmentId }),
      );

      expect(fetched.appointmentId).toBe(appointmentId);
      expect(fetched.crmCustomerId).toBe(customer.partyId);
      expect(new Date(fetched.startAt).toISOString()).toBe(new Date(booked.startAt).toISOString());
      expect(new Date(fetched.endAt).toISOString()).toBe(new Date(booked.endAt).toISOString());
    });

    it('A3 — reschedules an hour later, and the move persists', async () => {
      // Relative to the slot A1 actually got, which is not the one it first
      // asked for if that was taken. A move into an occupied hour is retried
      // further out for the same reason booking is.
      let moved = { startAt: new Date(), endAt: new Date() };
      let rescheduled;
      for (let attempt = 1; ; attempt += 1) {
        const start = new Date(new Date(booked.startAt).getTime() + attempt * 60 * 60_000);
        if (start.getUTCHours() > LATEST_MOVED_START_HOUR_UTC) {
          throw new Error(
            `rescheduleAppointment: every later hour up to ${LATEST_MOVED_START_HOUR_UTC}:00 UTC on ` +
              `${start.toISOString().slice(0, 10)} is taken, and a later one would fall outside opening hours`,
          );
        }
        moved = { startAt: start, endAt: new Date(start.getTime() + 60 * 60_000) };
        try {
          rescheduled = await advisor.shopManager.appointmentsApi.rescheduleAppointment({
            appointmentId,
            rescheduleAppointmentRequest: {
              newStartAt: moved.startAt,
              newEndAt: moved.endAt,
              reason: RescheduleAppointmentRequestReasonEnum.CustomerRequest,
              rescheduleReasonNotes: `Integration test reschedule [${context.runId}]`,
            },
          });
          break;
        } catch (error) {
          if (!(await isSlotConflict(error)) || attempt >= 10) {
            throw new Error(`rescheduleAppointment failed: ${await formatError(error)}`);
          }
        }
      }
      expect(new Date(rescheduled.startAt).toISOString()).toBe(moved.startAt.toISOString());

      const refetched = await advisor.shopManager.appointmentsApi.getAppointmentById({ appointmentId });
      expect(new Date(refetched.startAt).toISOString()).toBe(moved.startAt.toISOString());
      expect(new Date(refetched.endAt).toISOString()).toBe(moved.endAt.toISOString());
    });

    it('A4 — cancels, and a cancelled appointment cannot be rescheduled', async () => {
      const cancelled = await call('cancelAppointment', () =>
        advisor.shopManager.appointmentsApi.cancelAppointment({
        appointmentId,
        cancelAppointmentRequest: {
          cancellationReason: CancelAppointmentRequestCancellationReasonEnum.CustomerRequest,
          notes: `Integration test cancellation [${context.runId}]`,
        },
      }),
      );
      expect(cancelled.status.toUpperCase()).toContain('CANCEL');

      const later = window(60);
      const status = await expectHttpError(
        advisor.shopManager.appointmentsApi.rescheduleAppointment({
          appointmentId,
          rescheduleAppointmentRequest: {
            newStartAt: later.startAt,
            newEndAt: later.endAt,
            reason: RescheduleAppointmentRequestReasonEnum.CustomerRequest,
          },
        }),
        400,
        409,
        422,
      );
      console.log(`[A4] rescheduling a cancelled appointment is rejected with HTTP ${status}`);
    });
  });

  describe('A5 — appointment → estimate bridge', () => {
    it('is idempotent on the appointment: the second call returns the first estimate', async () => {
      const appointment = await bookAppointment(advisor);
      // The Idempotency-Key header replays the original response for a retry of
      // the same request, which would hide what this test proves: that the
      // bridge is idempotent on the appointment itself. So each call carries its
      // own key and the second one has to find the estimate by appointment id.
      const request = {
        createEstimateFromAppointmentRequest: {
          appointmentId: appointment.appointmentId,
          customerId: customer.partyId,
          vehicleId,
          locationId: context.referenceCache.locationId,
          requestedServices: serviceRequestIds.map(
            (id) => context.referenceCache.serviceNameById.get(id) ?? id,
          ),
        },
      };

      const first = await call('createEstimateFromAppointment (first)', () =>
        advisor.workorder.estimatesFromAppointmentsApi.createEstimateFromAppointment({
          ...request,
          idempotencyKey: crypto.randomUUID(),
        }),
      );
      expect(first.created).toBe(true);
      expect(first.estimateId).toBeTruthy();

      const second = await call('createEstimateFromAppointment (replay)', () =>
        advisor.workorder.estimatesFromAppointmentsApi.createEstimateFromAppointment({
          ...request,
          idempotencyKey: crypto.randomUUID(),
        }),
      );
      expect(second.created).toBe(false);
      expect(second.estimateId).toBe(first.estimateId);

      // The estimate the bridge made must be a real estimate, carrying the
      // appointment's customer and vehicle.
      const estimate = await call('getEstimate', () =>
        advisor.workorder.estimateAPIApi.getEstimate({ estimateId: first.estimateId }),
      );
      expect(readString(estimate, 'id', 'estimateId')).toBe(first.estimateId);
      expect(readString(estimate, 'crmPartyId', 'customerId')).toBe(customer.partyId);
      expect(readString(estimate, 'crmVehicleId', 'vehicleId')).toBe(vehicleId);
    }, 120_000);
  });

  describe('A6 — validation negative', () => {
    it('rejects a window that ends before it starts', async () => {
      const { startAt, endAt } = window(60);
      const status = await expectHttpError(
        advisor.shopManager.appointmentsApi.createAppointment({
          appointmentCreateRequest: {
            crmCustomerId: customer.partyId,
            crmVehicleId: vehicleId,
            locationId: context.referenceCache.locationId,
            startAt: endAt,
            endAt: startAt,
            serviceRequestIds,
          },
        }),
        400,
        422,
      );
      console.log(`[A6] endAt before startAt is rejected with HTTP ${status}`);
    });
  });

  describe('role-mode negatives', () => {
    itInRoleMode('a technician cannot book an appointment', async () => {
      await expectHttpError(bookAppointment(tech), 401, 403);
    });

    // Technicians are location scoped: shop_floor reaches only the shop the
    // technician is staffed at, and the bridge is gated on the body's locationId.
    // The same call the site technician makes below is refused to one from
    // another shop.
    itInRoleMode('a technician from another shop cannot bridge an appointment at the suite site', async () => {
      if (!personas.hasOwnAccount('tech3')) {
        console.log('[A] skipped: no peer-shop technician (tech3 needs ITEST_SEED_PASSWORD or ITEST_TECH3_*)');
        return;
      }
      const appointment = await bookAppointment(advisor);
      const status = await expectHttpError(
        otherTech.workorder.estimatesFromAppointmentsApi.createEstimateFromAppointment({
          idempotencyKey: crypto.randomUUID(),
          createEstimateFromAppointmentRequest: {
            appointmentId: appointment.appointmentId,
            customerId: customer.partyId,
            vehicleId,
            locationId: context.referenceCache.locationId,
          },
        }),
        403,
      );
      console.log(`[A] a technician from another shop refused the bridge with HTTP ${status}`);
    });

    // The shop-floor role writes up the work it finds, so bridging an appointment
    // into an estimate is a technician's to do (shop_floor grants, 2026-11).
    itInRoleMode('a technician can bridge an appointment into an estimate', async () => {
      const appointment = await bookAppointment(advisor);
      const bridged = await call('createEstimateFromAppointment (technician)', () =>
        tech.workorder.estimatesFromAppointmentsApi.createEstimateFromAppointment({
          idempotencyKey: crypto.randomUUID(),
          createEstimateFromAppointmentRequest: {
            appointmentId: appointment.appointmentId,
            customerId: customer.partyId,
            vehicleId,
            locationId: context.referenceCache.locationId,
          },
        }),
      );
      expect(bridged.estimateId).toBeTruthy();
    });
  });
});

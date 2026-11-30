/*
 * ACCELERATED COPY of ../suites/a-appointments.itest.ts (spec: Task A6).
 *
 * Same scenarios, same assertions, same role negatives. What differs is only what
 * the accelerated clock forces:
 *
 *   - business instants come from `accel.now()` (GET /system/time), never from
 *     `new Date()` or `Date.now()`;
 *   - a labor-bearing step runs only while the shop is open, via `accel.openNow()`;
 *   - fixed real-time sleeps are replaced by known virtual intervals
 *     (`accel.elapseVirtual`), because the backend measures its own accelerated
 *     clock and a round trip is already minutes of virtual labor;
 *   - schedule windows land inside a *real* future open window, because the slot
 *     arrives during the run rather than long after it.
 *
 * Keep this file and its twin in step: a change here that is not a clock or
 * calendar concern belongs in both.
 */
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
import { call, expectHttpError, formatError, retryWhileReplicating } from '../harness/http';
import { ItestConfig } from '../harness/ItestConfig';
import { loadContext, type ItestContext } from '../harness/ItestContext';
import { acceleratedFixture, type AcceleratedFixture } from './accelFixture';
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
 * Windows are virtual near-future times inside a real open window. A slot already
 * taken is retried elsewhere - every appointment any previous run booked is still
 * on the shared environment, and the backend refuses a double-booking.
 *
 * A6 is the test that only exists here: the booked slot's own start time *arrives*
 * during the run, so the whole book -> arrive -> convert path is observable. On a
 * normal clock it never is.
 */
describe('Suite A — appointments', () => {
  let context: ItestContext;
  let accel: AcceleratedFixture;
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
   * Refusals about the *slot* rather than the request, each answered by trying another
   * one: taken by an earlier run (400 "already booked"), or a HARD 409
   * SCHEDULING_CONFLICT for a closed day or out-of-hours slot. The last two should not
   * happen now that every slot is placed inside the published calendar, but the
   * backend's hours are whichever calendar was published last on a shared site — the
   * same set the normal-clock suite retries (#114).
   */
  const SLOT_REFUSALS = [SLOT_CONFLICT, 'FACILITY_CLOSED', 'OUTSIDE_OPERATING_HOURS'];

  /**
   * A window starting `offsetMinutes` after 09:00 UTC tomorrow.
   *
   * Callers pass an offset drawn at random rather than a fixed one: the backend
   * refuses a double-booking, and every appointment any previous run booked is
   * still on this environment, so no fixed schedule stays free. A wider range
   * lowers the odds of a clash but cannot remove them - `bookAppointment` is
   * what actually handles one, by trying somewhere else.
   */
  const window = async (offsetMinutes: number, durationMinutes: number) => {
    // Virtual time, and a *real* open window: the twin builds this from tomorrow
    // 09:00 by the laptop's clock, which on an accelerated backend is a date the
    // virtual clock left behind months ago. `futureWindow` starts from the virtual
    // now, lands on a day the shop actually opens, and keeps the slot inside its
    // hours.
    const lead = 1 + Math.floor(offsetMinutes / (24 * 60));
    return accel.futureWindow(lead, offsetMinutes % (24 * 60), durationMinutes);
  };

  /**
   * A slot somewhere in the coming virtual weeks, on the half hour.
   *
   * Narrower than the twin's ~140-day real spread, and deliberately so: the run is
   * only a year long in virtual time and the slot has to *arrive* while the suite
   * is still running for A6 to be able to convert it.
   */
  const randomOffsetMinutes = (maxLeadDays = 14) =>
    Math.floor(Math.random() * 20) * 30 + Math.floor(Math.random() * maxLeadDays) * 24 * 60;

  /** The refusal marker `error` carries, if it is one about the slot. */
  const slotRefusal = async (error: unknown): Promise<string | undefined> => {
    const message = error instanceof Error && !('response' in error) ? error.message : await formatError(error);
    return SLOT_REFUSALS.find((marker) => message.includes(marker));
  };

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
  const bookAppointment = async (as: DomainClients, options: { maxLeadDays?: number } = {}) => {
    for (let attempt = 1; ; attempt += 1) {
      const { startAt, endAt } = await window(randomOffsetMinutes(options.maxLeadDays), 60);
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
        // retryWhileReplicating wraps the failure, so the refusal is matched on
        // the message it carries rather than on the original error object.
        const refusal = await slotRefusal(error);
        if (!refusal || attempt >= 10) {
          throw error;
        }
        console.log(`[A] slot refused (${refusal}) on attempt ${attempt}; trying another`);
      }
    }
  };

  /**
   * Fails the suite up front when nobody at the location is staffed on the day
   * it books from (durion-positivity-sdk#94).
   *
   * The booking check counts ACTIVE technician staffing assignments effective on
   * the booked date, as stored. On a long-lived alpha an assignment written at
   * wall time starts months after the virtual now, so every booking is refused a
   * HARD MECHANIC_UNAVAILABLE and A2-A4 then fail on an undefined appointmentId,
   * which says nothing about the cause. The roster applies the same date filter
   * as the booking check, so an empty roster is that refusal, asked in advance.
   *
   * Polled briefly: the roster is a Kafka projection of pos-people, and the
   * seeder may have written the assignments moments before this suite started.
   */
  const assertTechniciansStaffed = async (on: Date) => {
    const locationId = context.referenceCache.locationId;
    const deadline = Date.now() + 60_000;
    for (;;) {
      const roster = await call('listLocationTechnicians', () =>
        admin.shopManager.technicianApi.listLocationTechnicians({ locationId, date: on }),
      );
      const staffed = roster.content?.length ?? 0;
      if (staffed > 0) {
        console.log(`[A] ${staffed} technician(s) staffed at ${locationId} on ${on.toISOString().substring(0, 10)}`);
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `No ACTIVE technician staffing assignment at location ${locationId} is effective on ` +
            `${on.toISOString().substring(0, 10)} (virtual), so every booking would be refused ` +
            'MECHANIC_UNAVAILABLE. The seeded assignments start after the virtual now: back-date them ' +
            '(durion-positivity-backend deployment/alpha/backdate-reference-data.sql) or reseed a wiped database.',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  };

  beforeAll(async () => {
    context = loadContext();
    accel = await acceleratedFixture();
    // The gate, applied once per suite: every scenario below is shop-floor or
    // service-desk work, so none of it starts before the shop opens. A copy whose
    // fixture is otherwise unused still needs this — it is the rule, not a helper.
    const openedAt = await accel.openNow('BAY');
    console.log(`[accel] suite starting at virtual ${openedAt.toISOString()} (scale ${accel.scale})`);
    personas = new Personas(ItestConfig.fromEnv());
    await personas.login();
    advisor = personas.as('advisor');
    admin = personas.as('admin');
    tech = personas.as('tech2');
    otherTech = personas.as('tech3');
    await assertTechniciansStaffed(openedAt);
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
      // Seeded from virtual time, not the laptop's: an unused placeholder still
      // ends up in a failure message, and a real date there reads as a bug.
      const virtualNow = await accel.now();
      let moved = { startAt: virtualNow, endAt: virtualNow };
      let rescheduled;
      for (let attempt = 1; ; attempt += 1) {
        // An hour later, unless that runs past closing: then the first slot after it
        // that fits the hours. The last run moved a Saturday 12:00 booking to 13:00,
        // after the 13:00 close, and was refused OUTSIDE_OPERATING_HOURS.
        //
        // And never earlier than an hour after the previous attempt: past a closing,
        // every `booked + N hours` maps to the same next opening, and a taken slot
        // there would be retried ten times over.
        const earliest = Math.max(
          new Date(booked.startAt).getTime() + attempt * 60 * 60_000,
          attempt > 1 ? moved.startAt.getTime() + 60 * 60_000 : 0,
        );
        const start = accel.calendar.slotOnOrAfter(new Date(earliest), 60);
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
          if (!(await slotRefusal(error)) || attempt >= 10) {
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

      const later = await window(randomOffsetMinutes(), 60);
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
      const { startAt, endAt } = await window(randomOffsetMinutes(), 60);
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

  describe('A6 — the booked slot arrives, and only then is it worked', () => {
    // Accelerated-only (spec: Task A6). On a normal clock a booked appointment's
    // start is days away and a test run is minutes long, so nothing ever waits for
    // it. Here the virtual clock reaches the slot, which makes the whole
    // book -> arrive -> convert path one test rather than two disconnected halves.
    it('waits for the appointment to become due, then bridges it', async () => {
      // Near, not anywhere in the coming fortnight: this test waits for the slot, and
      // fourteen virtual days at scale 1460 was 811 real seconds against the 600 s
      // timeout. One or two days ahead, plus a weekend or holiday skipped, is at most
      // about five virtual days — under 300 s at either scale alpha runs.
      const appointment = await bookAppointment(advisor, { maxLeadDays: 2 });
      const startAt = new Date(appointment.startAt);
      const before = await accel.now();
      expect(startAt.getTime()).toBeGreaterThan(before.getTime());

      const arrival = await accel.timer.waitUntil(startAt, `appointment ${appointment.appointmentId} to come due`);
      console.log(
        `[A6] slot ${startAt.toISOString()} arrived after ${arrival.realElapsedMs}ms real ` +
          `(scale ${arrival.observed.scale}); booked ${before.toISOString()}`,
      );
      expect(arrival.observed.virtualTime.getTime()).toBeGreaterThanOrEqual(startAt.getTime());

      // The slot is inside the shop's hours, which is what makes it workable at all.
      expect(accel.calendar.isOpen(startAt, 'BAY')).toBe(true);

      const bridged = await call('createEstimateFromAppointment (on arrival)', () =>
        advisor.workorder.estimatesFromAppointmentsApi.createEstimateFromAppointment({
          idempotencyKey: crypto.randomUUID(),
          createEstimateFromAppointmentRequest: {
            appointmentId: appointment.appointmentId,
            customerId: customer.partyId,
            vehicleId,
            locationId: context.referenceCache.locationId,
            requestedServices: serviceRequestIds.map(
              (id) => context.referenceCache.serviceNameById.get(id) ?? id,
            ),
          },
        }),
      );
      expect(bridged.estimateId).toBeTruthy();

      const estimate = await call('getEstimate', () =>
        advisor.workorder.estimateAPIApi.getEstimate({ estimateId: bridged.estimateId }),
      );
      expect(estimate.status).toBeTruthy();
      console.log(`[A6] estimate ${bridged.estimateId} created on arrival with status ${estimate.status}`);
    }, 600_000);
  });
});

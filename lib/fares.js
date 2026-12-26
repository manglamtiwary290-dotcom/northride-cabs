const FARE_KEYS = [
  'chandigarh_delhi',
  'chandigarh_noida',
  'chandigarh_ghaziabad',
  'chandigarh_gurugram',
  'chandigarh_patiala',
  'chandigarh_ludhiana',
  'chandigarh_amritsar'
];

const FARE_DEFAULTS = {
  chandigarh_delhi: 3199,
  chandigarh_noida: 3799,
  chandigarh_ghaziabad: 3699,
  chandigarh_gurugram: 3799,
  chandigarh_patiala: 2199,
  chandigarh_ludhiana: 2199,
  chandigarh_amritsar: 3199
};

const VEHICLE_LIMITS = {
  Hatchback: 4,
  Sedan: 4,
  SUV: 6,
  XUV: 7,
  'Premium SUV': 6,
  Premium: 4
};

const VEHICLE_MULTIPLIERS = {
  Hatchback: 0.9,
  Sedan: 1,
  SUV: 1.35,
  XUV: 1.45,
  'Premium SUV': 1.65,
  Premium: 1.75
};

const TRIP_TYPES = [
  'One Way',
  'Round Trip',
  'Local Rental',
  'Airport Transfer',
  'Outstation'
];

const ROUTE_DISTANCES_KM = {
  chandigarh_delhi: 250,
  chandigarh_noida: 265,
  chandigarh_ghaziabad: 255,
  chandigarh_gurugram: 280,
  chandigarh_patiala: 70,
  chandigarh_ludhiana: 105,
  chandigarh_amritsar: 230,
  chandigarh_haridwar: 215
};

const HUB_KEYWORDS = ['chandigarh', 'mohali', 'panchkula', 'zirakpur', 'kharar', 'tricity', 'tri-city', 'ixc'];

const DESTINATION_MATCHERS = [
  { key: 'chandigarh_delhi', label: 'Chandigarh to Delhi', tokens: ['delhi', 'igi', 'new delhi'] },
  { key: 'chandigarh_noida', label: 'Chandigarh to Noida', tokens: ['noida', 'greater noida'] },
  { key: 'chandigarh_ghaziabad', label: 'Chandigarh to Ghaziabad', tokens: ['ghaziabad'] },
  { key: 'chandigarh_gurugram', label: 'Chandigarh to Gurugram', tokens: ['gurugram', 'gurgaon'] },
  { key: 'chandigarh_patiala', label: 'Chandigarh to Patiala', tokens: ['patiala'] },
  { key: 'chandigarh_ludhiana', label: 'Chandigarh to Ludhiana', tokens: ['ludhiana'] },
  { key: 'chandigarh_amritsar', label: 'Chandigarh to Amritsar', tokens: ['amritsar'] },
  { key: 'chandigarh_haridwar', label: 'Chandigarh to Haridwar', tokens: ['haridwar'] }
];

const FARE_POLICY_INCLUDED = [
  'Dedicated vehicle & chauffeur',
  'Air-conditioning (in plains)',
  'Standard pickup & drop within city limits'
];

const FARE_POLICY_EXCLUDED = [
  'Toll & expressway charges (actuals)',
  'Parking & airport entry fees (actuals)',
  'State border taxes (actuals)',
  'Driver night allowance (10 PM – 6 AM)',
  'Waiting charges after 45 min grace',
  'GST if corporate invoice requested'
];

const QUOTATION_CONDITION = 'Indicative estimate only. Final fare is confirmed by NorthRide Cabs admin before dispatch.';
const PER_KM_RATE_NOTE = 'Extra km beyond included allowance billed per vehicle category rate';
const MINIMUM_DISTANCE_NOTE = 'Outstation round-trip minimum 250 km/day where applicable';
const TOLL_PARKING_NOTE = 'Tolls, expressway, parking & state border taxes extra at actuals';
const DRIVER_ALLOWANCE_NOTE = 'Driver night allowance applies for 10 PM – 6 AM / multi-day outstation trips';
const EXTRA_CHARGES_NOTE = 'Waiting charges apply after 45 min grace period; GST extra if invoice requested';

function matchKnownRoute(pickup, dropoff) {
  const p = String(pickup || '').toLowerCase();
  const d = String(dropoff || '').toLowerCase();

  const pickupIsHub = HUB_KEYWORDS.some(k => p.includes(k));
  const dropIsHub = HUB_KEYWORDS.some(k => d.includes(k));

  if (pickupIsHub) {
    for (const matcher of DESTINATION_MATCHERS) {
      if (matcher.tokens.some(t => d.includes(t))) {
        return matcher;
      }
    }
  } else if (dropIsHub) {
    for (const matcher of DESTINATION_MATCHERS) {
      if (matcher.tokens.some(t => p.includes(t))) {
        return matcher;
      }
    }
  }
  return null;
}

function getPassengerLimit(carCategory) {
  return VEHICLE_LIMITS[carCategory] || 7;
}

function calculateFareEstimate({ pickup, dropoff, tripType, carCategory, farePrices = {}, returnDate = '' }) {
  const mergedFares = { ...FARE_DEFAULTS, ...(farePrices || {}) };
  const routeMatch = matchKnownRoute(pickup, dropoff);
  const normalizedCategory = VEHICLE_MULTIPLIERS[carCategory] ? carCategory : 'Sedan';
  const multiplier = VEHICLE_MULTIPLIERS[normalizedCategory];
  const tripLower = String(tripType || '').toLowerCase();
  const isRoundTrip = tripLower.includes('round');
  const isLocalRental = tripLower.includes('local');

  const baseBreakdown = {
    routeKey: routeMatch ? routeMatch.key : null,
    routeLabel: routeMatch ? routeMatch.label : null,
    tripType: tripType || 'One Way',
    carCategory: normalizedCategory,
    vehicleMultiplier: multiplier,
    returnDate: returnDate || null,
    baseFare: null,
    estimatedTotal: null,
    estimatedDistanceKm: routeMatch ? (ROUTE_DISTANCES_KM[routeMatch.key] || null) : null,
    perKmRateNote: PER_KM_RATE_NOTE,
    minimumDistanceNote: MINIMUM_DISTANCE_NOTE,
    tollParkingNote: TOLL_PARKING_NOTE,
    driverAllowanceNote: DRIVER_ALLOWANCE_NOTE,
    extraChargesNote: EXTRA_CHARGES_NOTE,
    included: FARE_POLICY_INCLUDED,
    excluded: FARE_POLICY_EXCLUDED,
    quotationCondition: QUOTATION_CONDITION
  };

  if (isLocalRental && !routeMatch) {
    return {
      isOnRequest: true,
      estimatedFare: null,
      estimatedDistanceKm: null,
      displayFare: 'On request (local package)',
      breakdown: {
        ...baseBreakdown,
        note: 'Local rental packages (4hr/40km or 8hr/80km) are confirmed based on exact city itinerary and vehicle availability.'
      }
    };
  }

  if (!routeMatch || routeMatch.key === 'chandigarh_haridwar' || !mergedFares[routeMatch.key]) {
    return {
      isOnRequest: true,
      estimatedFare: null,
      estimatedDistanceKm: baseBreakdown.estimatedDistanceKm,
      displayFare: 'On request (confirmed by team)',
      breakdown: {
        ...baseBreakdown,
        note: 'Route fare depends on exact pickup/drop, travel date, and vehicle availability. Our team will share the final quote before confirmation.'
      }
    };
  }

  const sedanOneWay = Number(mergedFares[routeMatch.key]);
  const vehicleOneWay = multiplier === 1
    ? Math.round(sedanOneWay)
    : Math.round((sedanOneWay * multiplier) / 10) * 10;
  const estimatedFare = isRoundTrip
    ? Math.round((vehicleOneWay * 1.85) / 10) * 10
    : vehicleOneWay;

  const estimatedDistanceKm = isRoundTrip && baseBreakdown.estimatedDistanceKm
    ? baseBreakdown.estimatedDistanceKm * 2
    : baseBreakdown.estimatedDistanceKm;

  return {
    isOnRequest: false,
    estimatedFare,
    estimatedDistanceKm,
    displayFare: `₹${estimatedFare.toLocaleString('en-IN')}`,
    breakdown: {
      ...baseBreakdown,
      sedanBaseFare: sedanOneWay,
      baseFare: estimatedFare,
      estimatedTotal: estimatedFare,
      estimatedDistanceKm,
      note: isRoundTrip
        ? 'Indicative round-trip estimate — confirmed after itinerary review'
        : `Indicative one-way ${normalizedCategory} starting fare`
    }
  };
}

function calculateFleetEstimates({ pickup, dropoff, tripType, cars = [], farePrices = {}, returnDate = '' }) {
  return cars.map(car => {
    const estimate = calculateFareEstimate({
      pickup,
      dropoff,
      tripType,
      carCategory: car.category,
      farePrices,
      returnDate
    });
    return {
      carId: car.id,
      name: car.name,
      category: car.category,
      estimate
    };
  });
}

function getFarePolicySummary() {
  return {
    included: FARE_POLICY_INCLUDED,
    excluded: FARE_POLICY_EXCLUDED,
    perKmRateNote: PER_KM_RATE_NOTE,
    minimumDistanceNote: MINIMUM_DISTANCE_NOTE,
    tollParkingNote: TOLL_PARKING_NOTE,
    driverAllowanceNote: DRIVER_ALLOWANCE_NOTE,
    extraChargesNote: EXTRA_CHARGES_NOTE,
    quotationCondition: QUOTATION_CONDITION,
    tripTypes: TRIP_TYPES,
    vehicleLimits: VEHICLE_LIMITS,
    defaults: FARE_DEFAULTS
  };
}

module.exports = {
  FARE_KEYS,
  FARE_DEFAULTS,
  TRIP_TYPES,
  VEHICLE_LIMITS,
  VEHICLE_MULTIPLIERS,
  ROUTE_DISTANCES_KM,
  matchKnownRoute,
  getPassengerLimit,
  calculateFareEstimate,
  calculateFleetEstimates,
  getFarePolicySummary
};

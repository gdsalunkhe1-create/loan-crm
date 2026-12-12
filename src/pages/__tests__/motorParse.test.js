jest.mock('../../supabase', () => ({ supabase: {} }))
import { parseDateCell, normMobile, nextRenewal, effRenewal } from '../MotorInsurance'
test('dates', () => {
  expect(parseDateCell('15-03-2022')).toBe('2022-03-15')
  expect(parseDateCell('15/03/22')).toBe('2022-03-15')
  expect(parseDateCell('2022-03-15')).toBe('2022-03-15')
  expect(parseDateCell('15-Mar-2022')).toBe('2022-03-15')
  expect(parseDateCell(44635)).toBe('2022-03-15')
  expect(parseDateCell(new Date(2022, 2, 15))).toBe('2022-03-15')
  expect(parseDateCell('31-02-2022')).toBe(null)
})
test('mobile', () => {
  expect(normMobile('+91 98765 43210')).toBe('9876543210')
  expect(normMobile('09876543210')).toBe('9876543210')
  expect(normMobile('12345')).toBe(null)
})
test('renewal', () => {
  const today = new Date(2026, 11, 11)
  expect(nextRenewal('2022-12-20', today).toDateString()).toBe(new Date(2026, 11, 20).toDateString())
  expect(nextRenewal('2022-01-05', today).toDateString()).toBe(new Date(2027, 0, 5).toDateString())
  expect(nextRenewal('2020-02-29', new Date(2027, 0, 1)).toDateString()).toBe(new Date(2027, 1, 28).toDateString())
})
test('effective renewal prefers policy expiry over reg-date estimate', () => {
  expect(effRenewal({ reg_date: '2022-12-26', renewal_date: '2027-03-10' }).toDateString()).toBe(new Date(2027, 2, 10).toDateString())
  expect(effRenewal({ reg_date: null, renewal_date: null })).toBe(null)
})
test('WhatsApp template fills placeholders', () => {
  const { fillTemplate } = require('../MotorInsurance')
  const lead = { owner_name: 'SHASHIKANT GHORPADE', make: 'MAHINDRA', model: 'XUV3XO', reg_no: 'MH14MZ9034', renewal_date: '2027-01-05', insurer: 'ICICI Lombard', quoted_premium: 12500 }
  const out = fillTemplate('Hi {name}, {vehicle} {reg_no} due {expiry}. {insurer} ₹{premium} – {agent}, {company} {unknown}', lead, 'Yash Lad')
  expect(out).toBe('Hi Shashikant Ghorpade, Mahindra XUV3XO MH14MZ9034 due 05 Jan 2027. ICICI Lombard ₹12,500 – Yash Lad, Capital Volts {unknown}')
})
test('short vehicle names', () => {
  const { shortMake, shortModel } = require('../MotorInsurance')
  expect(shortMake('MAHINDRA MAHINDRA LIMITED')).toBe('Mahindra')
  expect(shortMake('HYUNDAI MOTOR INDIA LTD')).toBe('Hyundai')
  expect(shortMake('MARUTI SUZUKI INDIA LTD')).toBe('Maruti Suzuki')
  expect(shortMake('TATA MOTORS LTD')).toBe('Tata')
  expect(shortMake('MG MOTOR INDIA PVT LTD')).toBe('MG')
  expect(shortModel('XUV3XO AX5 DS MT Code-AATN0024E01-004')).toBe('XUV3XO AX5 DS MT')
  expect(shortModel('I20 ASTA(O) 1.2 KAPPA IVT SE Code-BIAN08G12IV2W09')).toBe('I20 ASTA(O) 1.2 KAPPA IVT SE')
})

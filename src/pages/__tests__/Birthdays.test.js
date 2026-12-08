import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { BirthdayPopup, BirthdayStrip, birthdayWishText } from '../Birthdays';

const mockRpc = jest.fn();
const mockUpsert = jest.fn();
jest.mock('../../supabase', () => ({
  supabase: {
    rpc: (...a) => mockRpc(...a),
    from: () => ({ upsert: (...a) => mockUpsert(...a), delete: () => ({ eq: () => ({ eq: () => Promise.resolve({ error: null }) }) }) }),
  },
}));

const row = (o) => ({
  cust_key: '9545550065', name: 'ANANTA JAGDEO DOKE', mobile: '9545550065', dob: '1975-12-08', next_birthday: '2026-12-08',
  days_until: 0, turning: 51, agent_ids: [], agent_names: null, tme: 'NEHA', last_bank: 'HDFC', last_status: 'REJECT',
  ever_disbursed: true, last_disb_amt: 500000, last_disb_date: '2023-02-06', last_disb_bank: 'HDFC', topup_eligible: true,
  wished: false, wished_by_name: null, wished_channel: null, ...o,
});

// CRA's jest config resets mock implementations before each test, so set them here
beforeEach(() => { mockRpc.mockReset(); mockUpsert.mockReset(); mockUpsert.mockResolvedValue({ error: null }); window.localStorage.clear(); });

test('wish text uses first names', () => {
  expect(birthdayWishText('ANANTA JAGDEO DOKE', 'Indramani T')).toBe('Happy Birthday Ananta! 🎂 Wishing you a wonderful year ahead. – Indramani, Capital Volts');
  expect(birthdayWishText('K KIRAN KUMAR', 'Admin')).toMatch(/^Happy Birthday Kiran!/);
});

test('popup lists today, WhatsApp marks wished, Done hides it for the day', async () => {
  mockRpc.mockResolvedValue({ data: [row()], error: null });
  const open = jest.spyOn(window, 'open').mockImplementation(() => null);
  const { unmount } = render(<BirthdayPopup userId="u1" userName="Indramani T" />);
  expect(await screen.findByText(/1 customer has a birthday today/)).toBeInTheDocument();
  expect(screen.getByText(/Top-up \/ BT eligible/)).toBeInTheDocument();
  fireEvent.click(screen.getByText('WhatsApp wish'));
  expect(open.mock.calls[0][0]).toMatch(/^https:\/\/wa\.me\/919545550065\?text=Happy%20Birthday%20Ananta/);
  await waitFor(() => expect(mockUpsert).toHaveBeenCalled());
  expect(mockUpsert.mock.calls[0][0]).toMatchObject({ cust_key: '9545550065', birthday: '2026-12-08', channel: 'whatsapp' });
  await waitFor(() => expect(mockRpc).toHaveBeenCalledTimes(2)); // list reloads after the wish
  expect(screen.getByText(/1 customer has a birthday today/)).toBeInTheDocument(); // stays open after the last wish
  fireEvent.click(screen.getByText('Done for today'));
  expect(screen.queryByText(/birthday today/)).toBeNull();
  unmount();
  const { container } = render(<BirthdayPopup userId="u1" userName="Indramani T" />);
  expect(container.textContent).toBe('');
  expect(mockRpc).toHaveBeenCalledTimes(2); // dismissed for today: no new fetch
  open.mockRestore();
});

test('popup stays hidden when everyone is already wished', async () => {
  mockRpc.mockResolvedValue({ data: [row({ wished: true, wished_by_name: 'Admin' })], error: null });
  render(<BirthdayPopup userId="u2" userName="Admin" />);
  await waitFor(() => expect(mockRpc).toHaveBeenCalled());
  expect(screen.queryByText(/birthday today/)).toBeNull();
});

test('strip shows summary, expands, filters top-up, and shows agent for admin', async () => {
  mockRpc.mockResolvedValue({ data: [row(), row({ cust_key: 'x', name: 'K KIRAN KUMAR', days_until: 6, next_birthday: '2026-12-14', ever_disbursed: false, topup_eligible: false, agent_names: 'Indramani T', last_bank: 'INDUSIND' })], error: null });
  render(<BirthdayStrip userId="u1" userName="Admin" role="admin" />);
  expect(await screen.findByText('1 today')).toBeInTheDocument();
  expect(screen.getByText(/2 in next 7 days · 1 top-up\/BT eligible/)).toBeInTheDocument();
  fireEvent.click(screen.getByText('Show ▾'));
  expect(screen.getByText('Agent: Indramani T')).toBeInTheDocument();
  expect(screen.getByText('TME: NEHA (no login)')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Top-up / BT'));
  expect(screen.queryByText('K KIRAN KUMAR')).toBeNull();
});

test('strip hides itself for an agent with no birthdays this week', async () => {
  mockRpc.mockResolvedValue({ data: [], error: null });
  const { container } = render(<BirthdayStrip userId="u3" userName="Saniraj B" role="agent" />);
  await waitFor(() => expect(mockRpc).toHaveBeenCalled());
  expect(container.textContent).toBe('');
});

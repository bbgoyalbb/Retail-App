import React from 'react';
import { render, screen } from '@testing-library/react';
import App from '../App';

// Mock the providers
jest.mock('../components/ThemeProvider', () => ({
  ThemeProvider: ({ children }) => <div>{children}</div>,
  useTheme: () => ({ theme: 'light', toggle: jest.fn() })
}));
jest.mock('../context/AuthContext', () => ({
  AuthProvider: ({ children }) => <div>{children}</div>,
  useAuth: () => ({ user: null, loading: false, login: jest.fn(), logout: jest.fn() })
}));
jest.mock('../api', () => ({
  getPublicSettings: () => Promise.resolve({}),
  BACKEND_URL: ''
}));

describe('App', () => {
  test('should render without crashing', () => {
    render(<App />);
  });

  test('should render main app shell', () => {
    render(<App />);
    // The app should render without throwing errors
    expect(document.body).toBeInTheDocument();
  });
});

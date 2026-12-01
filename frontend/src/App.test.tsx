import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import axios, { AxiosError, type AxiosAdapter, type AxiosResponse } from 'axios'
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App, { RouteAwareChatbot } from './App'
import { LoginPage } from './pages/AuthPages'
import { api } from './api/client'
import { ProtectedRoute } from './components/ProtectedRoute'
import { useAuthStore } from './store/auth'

function CurrentPath() {
  return <div>{useLocation().pathname}</div>
}

function CurrentLocation() {
  const location = useLocation()
  return <div data-testid="current-location">{`${location.pathname}${location.search}`}</div>
}

function HistoryBackButton() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>Browser Back</button>
}

function ProtectedRequestButton() {
  return <button onClick={() => void api.get('/protected').catch(() => undefined)}>Make protected request</button>
}

const originalApiAdapter = api.defaults.adapter

function renderLoginWithRoleRoutes(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route element={<ProtectedRoute allowedRoles={['ADMIN']} />}>
          <Route path="/admin" element={<CurrentPath />} />
        </Route>
        <Route element={<ProtectedRoute allowedRoles={['STUDENT']} />}>
          <Route path="/interview-studio" element={<CurrentPath />} />
        </Route>
        <Route path="/opportunities" element={<CurrentPath />} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  api.defaults.adapter = originalApiAdapter
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  useAuthStore.getState().logout(false, false)
})

describe('platform shell', () => {
  it('renders the recruitment landing shell with InternSphere branding', () => {
    const { container } = render(<BrowserRouter><App /></BrowserRouter>)
    expect(screen.getAllByText('Intern').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Sphere').length).toBeGreaterThan(0)
    expect(screen.getByText('Browse Internships')).toBeTruthy()
    expect(container.firstElementChild).toHaveClass('bg-transparent')
    expect(container.firstElementChild).not.toHaveClass('bg-slate-50', 'dark:bg-slate-950')
  })

  describe('Interview Studio chatbot visibility', () => {
    it.each([
      '/interview-studio',
      '/interview-studio/setup',
      '/interview-studio/session/17',
      '/interview-studio/report/17',
      '/interview-studio/history',
    ])('hides the help chatbot on %s', (path) => {
      const get = vi.spyOn(api, 'get')
      render(<MemoryRouter initialEntries={[path]}><RouteAwareChatbot /></MemoryRouter>)

      expect(screen.queryByRole('button', { name: 'Chat with InternSphere AI' })).not.toBeInTheDocument()
      expect(get).not.toHaveBeenCalled()
    })

    it('keeps the help chatbot available on other routes', async () => {
      vi.spyOn(api, 'get').mockResolvedValue({
        data: {
          enabled: true,
          mode: 'retrieval',
          retrieval: 'bm25',
          provider_ok: true,
          provider_configured: true,
          rag_enabled: true,
          indexed_chunk_count: 1,
          last_indexed_at: null,
        },
      } as never)
      render(<MemoryRouter initialEntries={['/opportunities']}><RouteAwareChatbot /></MemoryRouter>)

      expect(await screen.findByRole('button', { name: 'Chat with InternSphere AI' })).toBeInTheDocument()
    })
  })

  it('renders the login form', () => {
    render(<BrowserRouter><LoginPage /></BrowserRouter>)
    expect(screen.getByRole('heading', { name: 'Sign In' })).toBeTruthy()
    expect(screen.getByText('Enter your registered credentials to access your dashboard.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign In' })).toBeTruthy()
    expect(screen.getByPlaceholderText('you@example.com')).toBeTruthy()
    expect(screen.getByLabelText('Keep me signed in on this device')).not.toBeChecked()
    expect(screen.queryByRole('button', { name: /Recruiter|Admin/i })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Admin setup' })).toBeNull()
  })

  it('navigates to the company dashboard when the server returns the COMPANY role', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        access_token: 'company-access-token',
        refresh_token: 'company-refresh-token',
        role: 'COMPANY',
        user_id: 12,
        name: 'Example Company',
      },
    } as never)

    render(
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/company/jobs" element={<CurrentPath />} />
          <Route path="/opportunities" element={<CurrentPath />} />
          <Route path="/admin" element={<CurrentPath />} />
        </Routes>
      </MemoryRouter>
    )

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'company@example.com' },
    })
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'valid-password' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    await waitFor(() => expect(screen.getByText('/company/jobs')).toBeTruthy())
    expect(post).toHaveBeenCalledWith('/auth/login', {
      email: 'company@example.com',
      password: 'valid-password',
    })
    expect(useAuthStore.getState().session?.role).toBe('COMPANY')
    expect(sessionStorage.getItem('session')).not.toBeNull()
    expect(localStorage.getItem('session')).toBeNull()
  })

  it('replaces the login history entry after a successful sign-in', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        access_token: 'student-access-token',
        refresh_token: 'student-refresh-token',
        role: 'STUDENT',
        user_id: 14,
      },
    } as never)
    render(
      <MemoryRouter initialEntries={['/opportunities', '/login']}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/opportunities" element={<div>Student home</div>} />
        </Routes>
        <HistoryBackButton />
        <CurrentLocation />
      </MemoryRouter>,
    )
    fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'student@example.com' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'valid-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    expect(await screen.findByText('/opportunities')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
    expect(screen.getByText('/opportunities')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Sign In' })).not.toBeInTheDocument()
  })

  it('redirects an authenticated visitor away from the login route to their role home', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'student-access-token',
      refreshToken: 'student-refresh-token',
      role: 'STUDENT',
      userId: 91,
      email: 'student@example.com',
    })
    vi.spyOn(api, 'get').mockImplementation(async (path) => (
      path === '/auth/me'
        ? { data: { id: 91, email: 'student@example.com' } } as never
        : { data: [] } as never
    ))
    render(
      <MemoryRouter initialEntries={['/login']}>
        <App />
        <CurrentLocation />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('/opportunities')).toBeInTheDocument())
    expect(screen.queryByRole('heading', { name: 'Sign In' })).not.toBeInTheDocument()
  })

  it('loads the admin verification page with at most one auth and navigation counts request', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'admin-layout-request-check-token',
      refreshToken: 'admin-layout-request-check-refresh',
      role: 'ADMIN',
      userId: 95,
      email: 'admin@example.com',
    })
    const get = vi.spyOn(api, 'get').mockImplementation(async (path) => {
      if (path === '/auth/me') {
        return { data: { id: 95, email: 'admin@example.com', name: 'Admin' } } as never
      }
      if (path === '/navigation/counts') {
        return { data: { unread_notifications: 0 } } as never
      }
      if (path === '/admin/verifications') return { data: [] } as never
      return { data: [] } as never
    })

    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/admin/verifications']}>
          <App />
        </MemoryRouter>
      </StrictMode>,
    )

    expect(await screen.findByRole('heading', { name: 'Company Verifications' })).toBeInTheDocument()
    await waitFor(() => {
      expect(get.mock.calls.filter(([path]) => path === '/auth/me')).toHaveLength(1)
      expect(get.mock.calls.filter(([path]) => path === '/navigation/counts')).toHaveLength(1)
    })
  })

  it.each([
    ['/learning-library', 'STUDENT', '/opportunities'],
    ['/skill-insights', 'STUDENT', '/opportunities'],
    ['/admin/learning-library', 'ADMIN', '/admin'],
  ] as const)('redirects retired route %s to the %s user home', async (path, role, home) => {
    useAuthStore.getState().setSession({
      accessToken: 'active-access-token',
      refreshToken: 'active-refresh-token',
      role,
      userId: 94,
      email: 'user@example.com',
    })
    vi.spyOn(api, 'get').mockImplementation(async (requestPath) => (
      requestPath === '/auth/me'
        ? { data: { id: 94, email: 'user@example.com' } } as never
        : { data: [] } as never
    ))
    render(
      <MemoryRouter initialEntries={[path]}>
        <App />
        <CurrentLocation />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByTestId('current-location')).toHaveTextContent(home))
  })

  it('does not render a protected page after logout and browser Back', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'admin-access-token',
      refreshToken: 'admin-refresh-token',
      role: 'ADMIN',
      userId: 92,
      email: 'admin@example.com',
    })
    render(
      <MemoryRouter initialEntries={['/admin/previous', '/admin']}>
        <Routes>
          <Route element={<ProtectedRoute allowedRoles={['ADMIN']} />}>
            <Route
              path="/admin/*"
              element={<button onClick={() => useAuthStore.getState().logout()}>Sign out</button>}
            />
          </Route>
          <Route path="/login" element={<div>Login destination</div>} />
        </Routes>
        <HistoryBackButton />
        <CurrentLocation />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByText('/login')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
    await waitFor(() => expect(screen.getByTestId('current-location')).toHaveTextContent('/login'))
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument()
    expect(screen.getByText('Login destination')).toBeInTheDocument()
  })

  it('redirects to login when the refresh token is expired', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'expired-access-token',
      refreshToken: 'expired-refresh-token',
      role: 'STUDENT',
      userId: 93,
      email: 'student@example.com',
    })
    api.defaults.adapter = vi.fn<AxiosAdapter>(async (config) => {
      const response = {
        config,
        data: { detail: 'Not authenticated' },
        headers: {},
        status: 401,
        statusText: 'Unauthorized',
      } as AxiosResponse
      throw new AxiosError('Unauthorized', AxiosError.ERR_BAD_REQUEST, config, undefined, response)
    })
    vi.spyOn(axios, 'post').mockRejectedValue(new AxiosError(
      'Unauthorized',
      AxiosError.ERR_BAD_REQUEST,
      undefined,
      undefined,
      {
        config: {} as never,
        data: { detail: 'Invalid refresh token' },
        headers: {},
        status: 401,
        statusText: 'Unauthorized',
      } as AxiosResponse,
    ))
    render(
      <MemoryRouter initialEntries={['/interview-studio']}>
        <Routes>
          <Route element={<ProtectedRoute allowedRoles={['STUDENT']} />}>
            <Route path="/interview-studio" element={<ProtectedRequestButton />} />
          </Route>
          <Route path="/login" element={<div>Login destination</div>} />
        </Routes>
        <CurrentLocation />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Make protected request' }))

    await waitFor(() => expect(screen.getByTestId('current-location')).toHaveTextContent('/login?next='))
    expect(screen.getByText('Login destination')).toBeInTheDocument()
    expect(useAuthStore.getState().session).toBeNull()
  })

  it('persists the login session only when the device checkbox is selected', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        access_token: 'student-access-token',
        refresh_token: 'student-refresh-token',
        role: 'STUDENT',
        user_id: 13,
      },
    } as never)

    render(
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/opportunities" element={<CurrentPath />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'student@example.com' },
    })
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'valid-password' },
    })
    fireEvent.click(screen.getByLabelText('Keep me signed in on this device'))
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    await waitFor(() => expect(screen.getByText('/opportunities')).toBeTruthy())
    expect(localStorage.getItem('session')).not.toBeNull()
    expect(sessionStorage.getItem('session')).toBeNull()
  })

  it('shows the cross-tab session-change banner for persistent sessions', async () => {
    vi.useFakeTimers()
    useAuthStore.getState().setSession({
      accessToken: 'student-access-token',
      refreshToken: 'student-refresh-token',
      userId: 301,
      role: 'STUDENT',
      email: 'student@example.com',
    }, 'local')
    vi.spyOn(api, 'get').mockResolvedValue({ data: {} } as never)
    render(<MemoryRouter><App /></MemoryRouter>)

    act(() => {
      fireEvent(window, new StorageEvent('storage', {
        key: 'session',
        newValue: JSON.stringify({
          accessToken: 'company-access-token',
          refreshToken: 'company-refresh-token',
          userId: 302,
          role: 'COMPANY',
          email: 'company@example.com',
        }),
        storageArea: localStorage,
      }))
    })

    const notice = screen.getAllByRole('alert').find((element) =>
      element.textContent?.includes('Your session changed in another tab'),
    )
    expect(notice).toBeDefined()
  })

  it('opens the saved internships destination from the Internships menu without a Placement Hub entry', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'student-access-token',
      refreshToken: 'student-refresh-token',
      userId: 21,
      role: 'STUDENT',
      email: 'student@example.com',
      name: 'Student',
    })
    const get = vi.spyOn(api, 'get').mockImplementation(async (path) => {
      if (path === '/auth/me') return { data: { id: 21, email: 'student@example.com', name: 'Student' } } as never
      if (path === '/notifications' || path === '/internships/saved') return { data: [] } as never
      return { data: { items: [], total: 0, applications: [], counts: {} } } as never
    })

    render(<MemoryRouter initialEntries={['/opportunities']}><App /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))

    expect(screen.queryByRole('menuitem', { name: /Placement Hub/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))
    fireEvent.click(screen.getByRole('button', { name: /Internships/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Saved internships/ }))

    await waitFor(() => expect(get).toHaveBeenCalledWith('/internships/saved'))
    expect(await screen.findByText('No saved internships', {}, { timeout: 5000 })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Saved Roles' }).className).toContain('bg-indigo-600')
  })

  it('renders a real not-found page for an unknown college dashboard route', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'student-access-token',
      refreshToken: 'student-refresh-token',
      userId: 21,
      role: 'STUDENT',
      email: 'student@example.com',
      name: 'Student',
    })
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] } as never)
    render(
      <MemoryRouter initialEntries={['/college/dashboard']}>
        <App />
        <CurrentPath />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy()
    expect(screen.getByText('/college/dashboard')).toBeTruthy()
  })

  it('renders a real not-found page for an unknown endorsement link', async () => {
    render(
      <MemoryRouter initialEntries={['/endorse/example-token']}>
        <App />
        <CurrentPath />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy()
    expect(screen.getByText('/endorse/example-token')).toBeTruthy()
  })

  it('retains the full interview URL when a logged-out visitor is sent to sign in', async () => {
    render(
      <MemoryRouter initialEntries={['/interviews?tab=upcoming&highlight=17']}>
        <App />
        <CurrentLocation />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('heading', { name: 'Sign In' })).toBeTruthy()
    expect(screen.getByTestId('current-location').textContent).toBe('/login?next=%2Finterviews%3Ftab%3Dupcoming%26highlight%3D17')
  })

  it('returns a student to the requested interview page after login', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] } as never)
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        access_token: 'student-access-token',
        refresh_token: 'student-refresh-token',
        role: 'STUDENT',
        user_id: 72,
      },
    } as never)
    render(
      <MemoryRouter initialEntries={['/login?next=%2Finterviews%3Ftab%3Dupcoming%26highlight%3D17']}>
        <App />
        <CurrentLocation />
      </MemoryRouter>,
    )
    fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'student@example.com' } })
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'valid-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    await waitFor(() => {
      expect(screen.getByTestId('current-location')).toHaveTextContent('/interviews?tab=upcoming&highlight=17')
    })
    expect(await screen.findByRole('heading', { name: 'Interviews & Meetings' })).toBeTruthy()
    expect(screen.getByText('/interviews?tab=upcoming&highlight=17')).toBeTruthy()
  })

  it('sends an admin to /admin when next points to the student Interview Studio', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({
      data: { access_token: 'admin-token', refresh_token: 'admin-refresh', role: 'ADMIN', user_id: 73 },
    } as never)
    renderLoginWithRoleRoutes('/login?next=%2Finterview-studio')

    fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'admin@example.com' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'valid-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    expect(await screen.findByText('/admin')).toBeInTheDocument()
  })

  it('sends a student to /interview-studio when next requests it', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({
      data: { access_token: 'student-token', refresh_token: 'student-refresh', role: 'STUDENT', user_id: 72 },
    } as never)
    renderLoginWithRoleRoutes('/login?next=%2Finterview-studio')

    fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'student@example.com' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'valid-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    expect(await screen.findByText('/interview-studio')).toBeInTheDocument()
  })

  it('ignores an external next URL and sends the student to their home', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({
      data: { access_token: 'student-token', refresh_token: 'student-refresh', role: 'STUDENT', user_id: 72 },
    } as never)
    renderLoginWithRoleRoutes('/login?next=https%3A%2F%2Fevil.example')

    fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'student@example.com' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'valid-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    expect(await screen.findByText('/opportunities')).toBeInTheDocument()
  })

  it('sends a signed-in admin to /admin from the wrong-role page', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'admin-token',
      refreshToken: 'admin-refresh',
      role: 'ADMIN',
      userId: 73,
      email: 'admin@example.com',
    })
    renderLoginWithRoleRoutes('/interview-studio')

    expect(await screen.findByText('/admin')).toBeInTheDocument()
  })

  it('redirects an admin opening a student page to the admin home', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'admin-access-token',
      refreshToken: 'admin-refresh-token',
      userId: 73,
      role: 'ADMIN',
      email: 'admin@example.com',
    })
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] } as never)
    render(<MemoryRouter initialEntries={['/interviews']}><App /></MemoryRouter>)

    expect(await screen.findByRole('heading', { name: 'Platform Admin Dashboard' })).toBeTruthy()
    expect(screen.queryByText('Browse Internships')).toBeNull()
  })

  it('keeps the Interview Studio route student-only', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'company-access-token',
      refreshToken: 'company-refresh-token',
      userId: 88,
      role: 'COMPANY',
      email: 'company@example.com',
    })
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] } as never)
    render(
      <MemoryRouter initialEntries={['/interview-studio']}>
        <App />
        <CurrentLocation />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByTestId('current-location')).toHaveTextContent('/company/jobs'))
    expect(screen.queryByText('Practice interviews with AI')).not.toBeInTheDocument()
  })

  it('allows admins to use notifications and their personal mailbox without exposing security codes', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'admin-access-token',
      refreshToken: 'admin-refresh-token',
      userId: 75,
      role: 'ADMIN',
      email: 'admin@example.com',
    })
    const get = vi.spyOn(api, 'get').mockImplementation(async (path) => {
      if (path === '/notifications') {
        return {
          data: [
            { id: 1, title: 'System update', body: 'A new update is available.', notification_type: 'SYSTEM', created_at: new Date().toISOString() },
            { id: 2, title: 'Security code 123456', body: 'Use this code: 123456', notification_type: 'OTP', created_at: new Date().toISOString() },
          ],
        } as never
      }
      if (path === '/me/emails') {
        return {
          data: [{
            id: 'mail-1',
            to: 'admin@example.com',
            from: 'security@example.com',
            subject: 'Your verification code is 654321',
            body: 'Use code 654321 to sign in.',
            created_at: new Date().toISOString(),
          }],
        } as never
      }
      return { data: { unread_notifications: 1 } } as never
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue({ data: null } as never)
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ data: null } as never)

    render(<MemoryRouter initialEntries={['/notifications']}><App /></MemoryRouter>)

    expect(await screen.findByRole('heading', { name: 'Notifications & Mailbox' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))
    expect(screen.getByRole('menuitem', { name: /Notifications & Mailbox/ })).toHaveAttribute('href', '/notifications')
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))
    await waitFor(() => expect(get).toHaveBeenCalledWith('/notifications'))
    expect(screen.getByText('System update')).toBeInTheDocument()
    expect(screen.queryByText(/123456/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('System update'))
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/notifications/1/read'))

    fireEvent.click(screen.getByRole('button', { name: /Mark all read/ }))
    await waitFor(() => expect(post).toHaveBeenCalledWith('/notifications/read-all'))

    fireEvent.click(screen.getByRole('button', { name: /My Direct Emails/ }))
    expect(await screen.findByText('Your verification code is ••••••')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View email:/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/654321/)).not.toBeInTheDocument()
    expect(get).toHaveBeenCalledWith('/notifications')
    expect(get).toHaveBeenCalledWith('/me/emails')
  })

  it('routes admins to skill assessment management from the admin menu', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'admin-access-token',
      refreshToken: 'admin-refresh-token',
      userId: 78,
      role: 'ADMIN',
      email: 'admin@example.com',
    })
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] } as never)

    render(<MemoryRouter initialEntries={['/admin/skill-assessments']}><App /></MemoryRouter>)

    expect(await screen.findByRole('heading', { name: 'Skill assessments' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))
    expect(screen.getByRole('menuitem', { name: 'Skill assessments' })).toHaveAttribute('href', '/admin/skill-assessments')
    expect(screen.queryByRole('heading', { name: "This page isn't available for your account" })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Page not found' })).not.toBeInTheDocument()
  })

  it.each(['STUDENT', 'COMPANY'] as const)('%s can open notifications without reaching an unavailable or 404 page', async (role) => {
    useAuthStore.getState().setSession({
      accessToken: `${role.toLowerCase()}-access-token`,
      refreshToken: `${role.toLowerCase()}-refresh-token`,
      userId: role === 'STUDENT' ? 76 : 77,
      role,
      email: `${role.toLowerCase()}@example.com`,
    })
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] } as never)
    render(<MemoryRouter initialEntries={['/notifications']}><App /></MemoryRouter>)

    expect(await screen.findByRole('heading', { name: 'Notifications & Mailbox' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: "This page isn't available for your account" })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Page not found' })).not.toBeInTheDocument()
  })

  it('renders the shared interviews page for a company account', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'company-access-token',
      refreshToken: 'company-refresh-token',
      userId: 74,
      role: 'COMPANY',
      email: 'company@example.com',
    })
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] } as never)
    render(<MemoryRouter initialEntries={['/interviews?tab=upcoming']}><App /></MemoryRouter>)

    expect(await screen.findByRole('heading', { name: 'Interviews & Meetings' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Page not found' })).toBeNull()
    expect(screen.getAllByRole('link', { name: 'Interviews' }).some((link) =>
      link.getAttribute('href') === '/interviews?tab=upcoming',
    )).toBe(true)
  })

  it('opens student analytics from the Analytics menu item', async () => {
    useAuthStore.getState().setSession({
      accessToken: 'student-access-token',
      refreshToken: 'student-refresh-token',
      userId: 21,
      role: 'STUDENT',
      email: 'student@example.com',
      name: 'Student',
    })
    vi.spyOn(api, 'get').mockImplementation(async (path) => {
      if (path === '/auth/me') return { data: { id: 21, email: 'student@example.com', name: 'Student' } } as never
      if (path === '/notifications' || path === '/internships/saved' || path === '/interviews/my') return { data: [] } as never
      if (path === '/analytics/overview') {
        return {
          data: {
            funnel: { applied: 0, screened: 0, interviews: 0, offers: 0 },
            domains: [],
          },
        } as never
      }
      return { data: { applications: [], counts: {} } } as never
    })

    render(<MemoryRouter initialEntries={['/opportunities']}><App /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Analytics' }))

    expect(await screen.findByRole('heading', { name: 'My Analytics' })).toBeTruthy()
  })
})

// import { Outlet, useLocation } from 'react-router-dom'
import { Outlet } from 'react-router-dom'
import Navbar from './components/Navbar'
// import PromoBanner from './components/PromoBanner'
import './landing.css'

export default function LandingLayout() {
  // The $1-first-week countdown banner is a homepage sales-momentum device,
  // out of place on every other marketing page (blog, careers, affiliates,
  // pricing, etc.), so it only shows on the homepage itself.
  // const { pathname } = useLocation()
  // const isHomepage = pathname === '/'

  return (
    <div className="landing">
      {/* $1-first-week countdown banner, off while pricing is $40/month with no trial. */}
      {/* {isHomepage && <PromoBanner />} */}
      <Navbar />
      <Outlet />
    </div>
  )
}

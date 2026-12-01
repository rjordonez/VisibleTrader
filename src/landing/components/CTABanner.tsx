import { Link } from 'react-router-dom'

export default function CTABanner() {
  return (
    <div className="cta-banner">
      <h2>Stop trading blind.</h2>
      {/* <p>See every tracked wallet's next move, the moment it happens — first week just $1.</p> */}
      <p>See every tracked wallet's next move, the moment it happens. Just $40/month.</p>
      <Link to="/signup" className="btn-primary cta-banner-btn">Get started</Link>
    </div>
  )
}

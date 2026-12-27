import appIcon from '../../assets/nfm-app-icon.png';

interface BrandProps {
  version?: string;
}

export function Brand({ version }: BrandProps) {
  return (
    <div className="brand">
      <img src={appIcon} alt="" aria-hidden="true" className="brand-symbol" width={38} height={38} />
      <span className="brand-caption">
        <span>
          NFM <strong>Downloader</strong>
        </span>
        {version ? <span className="brand-version">v{version}</span> : null}
      </span>
    </div>
  );
}

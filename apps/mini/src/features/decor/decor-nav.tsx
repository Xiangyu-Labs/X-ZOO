import { useMemo } from 'react';
import { navigate } from '@/platform';
import { NavBar, NavBarLead } from '@/ui/nav-bar';
import { SearchBar } from '@/ui/search-bar';
import { previewOnly, type ResolvedPage } from './decor-page';
import './decor-nav.scss';

/** Only one search entry: hoist the bar block and remove it from the page rendered below. */
export function useHomeLayout(data: ResolvedPage | undefined) {
  // The page's own 搜索框 block is the search entry: in the bar when it asks to be, else further
  // down, and the bar then only says where you are.
  const searchBlock = data?.blocks.find((block) => block.type === 'searchBar');
  const navSearch = searchBlock?.props.inNavBar === true ? searchBlock : null;
  const page = useMemo(
    () =>
      data && navSearch
        ? { ...data, blocks: data.blocks.filter((block) => block !== navSearch) }
        : data,
    [data, navSearch],
  );

  return { page, searchBlock, navSearch };
}

export function HomeNav({
  title,
  layout,
  preview = false,
}: {
  title: string;
  layout: ReturnType<typeof useHomeLayout>;
  preview?: boolean;
}) {
  const { page, searchBlock, navSearch } = layout;
  const root = page?.root.props;
  const logo = root?.navStyle === 'logo' ? (root.navLogo ?? null) : null;
  const placeholder = navSearch?.props.placeholder;
  const openSearch = preview ? previewOnly : () => navigate({ route: 'search', params: {} });
  return (
    <NavBar background={root?.navBackground}>
      {navSearch ? (
        <>
          <NavBarLead logo={logo} title={title} beside />
          <SearchBar
            className="decor-nav__search"
            placeholder={typeof placeholder === 'string' && placeholder ? placeholder : undefined}
            onOpen={openSearch}
          />
        </>
      ) : searchBlock ? (
        <NavBarLead logo={logo} title={title} />
      ) : (
        <>
          {logo ? <NavBarLead logo={logo} title={title} beside /> : null}
          <SearchBar className="decor-nav__search" onOpen={openSearch} />
        </>
      )}
    </NavBar>
  );
}

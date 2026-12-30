import type { DbClient } from '@/lib/db/client';
import { newId, nowIso } from '@/lib/db/client';
import { DomainError, safeJsonParse } from '@/lib/utils/format';

export type CatalogueSuperCategory =
  | 'nigerian_foods'
  | 'other_african'
  | 'intercontinental'
  | 'breakfast_light'
  | 'meat_poultry'
  | 'fish_seafood'
  | 'drinks_beverages'
  | 'whisky_cognac'
  | 'red_wines'
  | 'white_wines'
  | 'beer_stout'
  | 'soft_drinks'
  | 'spirits_liqueurs'
  | 'champagne_sparkling'
  | 'energy_water_juices'
  | 'cocktails_mocktails'
  | 'desserts_snacks';

export const SUPER_CATEGORY_LABELS: Record<CatalogueSuperCategory, string> = {
  nigerian_foods: 'Nigerian Foods',
  other_african: 'Other African Foods',
  intercontinental: 'Intercontinental Foods',
  breakfast_light: 'Breakfast & Light Meals',
  meat_poultry: 'Meat & Poultry',
  fish_seafood: 'Fish & Seafood',
  drinks_beverages: 'Drinks & Beverages',
  whisky_cognac: 'Whisky & Cognac',
  red_wines: 'Red Wines',
  white_wines: 'White Wines',
  beer_stout: 'Beer & Stout',
  soft_drinks: 'Soft Drinks & Malt',
  spirits_liqueurs: 'Spirits (Vodka, Gin, Rum, Brandy, Tequila)',
  champagne_sparkling: 'Champagne & Sparkling Wine',
  energy_water_juices: 'Energy Drinks, Water & Fruit Juices',
  cocktails_mocktails: 'Cocktails, Mocktails & Non-Alcoholic',
  desserts_snacks: 'Desserts & Snacks',
};

export const BEVERAGE_SUPER_CATEGORIES: CatalogueSuperCategory[] = [
  'whisky_cognac',
  'red_wines',
  'white_wines',
  'beer_stout',
  'soft_drinks',
  'spirits_liqueurs',
  'champagne_sparkling',
  'energy_water_juices',
  'cocktails_mocktails',
  'drinks_beverages',
];

export interface BeverageSizeVariant {
  label: string;
  volumeMl: number;
  suggestedPrice: number;
  suggestedPurchasePrice?: number;
  isFractional?: boolean;
  servingSizeMl?: number;
}

const MEAT_PREPS = ['Fried', 'Grilled', 'Roasted', 'Boiled', 'Smoked', 'Peppered', 'Barbecued', 'Stewed'];
const FISH_PREPS = ['Grilled', 'Fried', 'Peppered', 'Stewed', 'Barbecued', 'Roasted', 'Smoked'];

// Compact tuple: [name, superCategory, subCategory, country, deptType, prodType, unit, img, ingredients, meatFishType, preps, isAlcoholic, price]
type CatSeedTuple = [
  string,
  CatalogueSuperCategory,
  string,
  string,
  'kitchen' | 'bar',
  'prepared_food' | 'beverage' | 'ingredient',
  string,
  string,
  string[],
  string,
  string[],
  number,
  number,
];

const RICE_IMG = '/images/food-rice.svg';
const SOUP_IMG = '/images/food-soup.svg';
const GRILL_IMG = '/images/food-grill.svg';
const DRINK_SOFT = '/images/drink-soft.svg';
const DRINK_COCKTAIL = '/images/drink-cocktail.svg';
const DRINK_WINE = '/images/drink-wine.svg';
const DRINK_JUICE = '/images/drink-juice.svg';

const RAW_CATALOGUE_SEEDS: CatSeedTuple[] = [
  // ======================== A. NIGERIAN FOODS ========================
  // Rice dishes
  ['Jollof Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Tomato', 'Pepper', 'Onion', 'Vegetable oil', 'Seasoning', 'Chicken stock'], '', ['Party Smoky', 'Classic'], 0, 5500],
  ['Nigerian Fried Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Mixed vegetables', 'Sweet corn', 'Liver', 'Seasoning', 'Vegetable oil'], 'Liver', ['Classic'], 0, 6000],
  ['Coconut Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Coconut milk', 'Shrimps', 'Onion', 'Pepper', 'Seasoning'], 'Shrimps', ['Classic'], 0, 6500],
  ['White Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Long grain rice', 'Salt'], '', ['Steamed'], 0, 3000],
  ['Ofada Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Local Ofada rice', 'Green pepper', 'Locust beans', 'Palm oil', 'Assorted meat'], 'Beef', ['With Ayamase'], 0, 7500],
  ['Banga Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Palm nut extract', 'Scent leaf', 'Dried fish', 'Crayfish'], 'Dried Fish', ['Traditional'], 0, 6500],
  ['Native Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Palm oil', 'Locust beans', 'Smoked fish', 'Ponmo', 'Scent leaf'], 'Smoked Fish', ['Traditional'], 0, 6800],
  ['Palm Oil Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Palm oil', 'Crayfish', 'Onion', 'Pepper'], 'Crayfish', ['Traditional'], 0, 5500],
  ['Rice and Beans', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Honey beans', 'Tomato stew', 'Onion'], '', ['Stewed'], 0, 4500],
  ['Rice and Stew', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['White rice', 'Tomato pepper stew', 'Beef', 'Onion'], 'Beef', ['Stewed'], 0, 5500],
  ['Ayamase Rice', 'nigerian_foods', 'Rice dishes', 'Nigeria', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Ofada rice', 'Green bell pepper', 'Bleached palm oil', 'Locust beans', 'Assorted meat'], 'Beef', ['Peppered'], 0, 8000],

  // Soups
  ['Egusi Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Melon seeds', 'Palm oil', 'Spinach', 'Crayfish', 'Beef', 'Stockfish'], 'Beef', ['Fried Egusi', 'Lumpy'], 0, 6500],
  ['Ogbono Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Ogbono seeds', 'Palm oil', 'Okra', 'Crayfish', 'Stockfish', 'Beef'], 'Stockfish', ['Classic'], 0, 6500],
  ['Oha Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Oha leaves', 'Cocoyam', 'Uziza', 'Stockfish', 'Goat meat', 'Palm oil'], 'Goat Meat', ['Traditional'], 0, 7500],
  ['Nsala Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Catfish', 'Yam thickener', 'Utazi', 'Uziza', 'Crayfish'], 'Catfish', ['Boiled'], 0, 8500],
  ['Bitterleaf Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Bitterleaf', 'Cocoyam', 'Palm oil', 'Stockfish', 'Beef', 'Ogiri'], 'Beef', ['Traditional'], 0, 7000],
  ['Okra Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Fresh okra', 'Palm oil', 'Crayfish', 'Dried fish', 'Beef'], 'Dried Fish', ['Seafood', 'Assorted'], 0, 6000],
  ['Efo Riro', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Spinach', 'Tatashe', 'Locust beans', 'Palm oil', 'Ponmo', 'Smoked fish'], 'Beef', ['Rich Stew'], 0, 7000],
  ['Edikang Ikong', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Pumpkin leaf', 'Waterleaf', 'Periwinkle', 'Beef', 'Dried fish', 'Palm oil'], 'Periwinkle', ['Calabar Style'], 0, 8000],
  ['Afang Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Afang leaf', 'Waterleaf', 'Periwinkle', 'Stockfish', 'Beef', 'Palm oil'], 'Periwinkle', ['Traditional'], 0, 8000],
  ['Banga Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Palm nut fruit', 'Catfish', 'Dried fish', 'Oburunbebe stick', 'Scent leaf'], 'Catfish', ['Delta Style'], 0, 7500],
  ['Ewedu Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Jute leaves', 'Locust beans', 'Potash', 'Crayfish'], '', ['Traditional'], 0, 3500],
  ['Gbegiri', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Peeled beans', 'Palm oil', 'Locust beans', 'Crayfish'], '', ['Abula'], 0, 3500],
  ['Groundnut Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Roasted groundnuts', 'Chicken', 'Bitterleaf', 'Onion', 'Crayfish'], 'Chicken', ['Traditional'], 0, 6500],
  ['Ora Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Ora leaves', 'Cocoyam', 'Assorted meat', 'Stockfish'], 'Beef', ['Traditional'], 0, 7000],
  ['Onugbu Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Onugbu bitterleaf', 'Cocoyam', 'Stockfish', 'Goat meat'], 'Goat Meat', ['Traditional'], 0, 7500],
  ['Achi Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Achi thickener', 'Ugwu leaf', 'Palm oil', 'Beef', 'Dried fish'], 'Beef', ['Traditional'], 0, 6500],
  ['Ofe Owerri', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Okazi', 'Uziza', 'Stockfish', 'Goat meat', 'Snails', 'Cocoyam'], 'Snail', ['Rich Assorted'], 0, 9500],
  ['Fisherman Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Fresh fish', 'Prawns', 'Crab', 'Periwinkle', 'Okra', 'Palm oil'], 'Prawns', ['Seafood'], 0, 11000],
  ['Vegetable Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Ugu leaves', 'Waterleaf', 'Palm oil', 'Crayfish', 'Beef'], 'Beef', ['Traditional'], 0, 6500],
  ['White Soup', 'nigerian_foods', 'Soups', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Goat meat', 'Catfish', 'Yam thickener', 'Uziza', 'Ehuru'], 'Goat Meat', ['Boiled'], 0, 8000],

  // Swallow
  ['Pounded Yam', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['White yam', 'Water'], '', ['Smooth Pounded'], 0, 2000],
  ['Fufu', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Fermented cassava'], '', ['Steamed'], 0, 1500],
  ['Garri', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Cassava flakes', 'Hot water'], '', ['Classic'], 0, 1200],
  ['Eba', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Yellow or white garri', 'Hot water'], '', ['Yellow', 'White'], 0, 1200],
  ['Semovita', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Semolina flour', 'Water'], '', ['Smooth'], 0, 1500],
  ['Amala', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Yam flour', 'Hot water'], '', ['Traditional'], 0, 1500],
  ['Wheat', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Whole wheat flour', 'Water'], '', ['Smooth'], 0, 1500],
  ['Tuwo Shinkafa', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Soft rice flour', 'Water'], '', ['Northern Style'], 0, 1800],
  ['Tuwo Masara', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Maize flour', 'Water'], '', ['Northern Style'], 0, 1500],
  ['Starch', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Cassava starch', 'Palm oil'], '', ['Delta Style'], 0, 1800],
  ['Akpu', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Fermented cassava paste'], '', ['Traditional'], 0, 1500],
  ['Plantain Fufu', 'nigerian_foods', 'Swallow', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Unripe plantain flour', 'Water'], '', ['Healthy Choice'], 0, 2000],

  // Other Nigerian meals
  ['Abacha', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Dried shredded cassava', 'Palm oil', 'Potash', 'Ugba', 'Stockfish', 'Garden egg'], 'Stockfish', ['African Salad'], 0, 5500],
  ['Nkwobi', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Cow foot', 'Palm oil', 'Potash', 'Ehuru', 'Utazi', 'Pepper'], 'Cow Leg', ['Spicy'], 0, 7500],
  ['Isi Ewu', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Goat head', 'Palm oil', 'Potash', 'Ehuru', 'Utazi'], 'Goat Meat', ['Spicy'], 0, 9500],
  ['Ukwa', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['African breadfruit', 'Palm oil', 'Dry fish', 'Pepper'], 'Dried Fish', ['Traditional'], 0, 6000],
  ['Yam Porridge', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Yam', 'Palm oil', 'Tomato pepper', 'Crayfish', 'Scent leaf'], '', ['Asaro'], 0, 4500],
  ['Beans Porridge', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Honey beans', 'Palm oil', 'Pepper', 'Crayfish', 'Onion'], '', ['Stewed'], 0, 4000],
  ['Moi Moi', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Peeled beans', 'Pepper', 'Onion', 'Egg', 'Corned beef'], '', ['Steamed'], 0, 2000],
  ['Akara', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Peeled beans', 'Pepper', 'Onion', 'Vegetable oil'], '', ['Fried'], 0, 1500],
  ['Ewa Agoyin', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Soft mashed beans', 'Agoyin pepper sauce', 'Palm oil'], '', ['Peppered'], 0, 4500],
  ['Agidi', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Corn starch', 'Banana leaves'], '', ['Steamed'], 0, 1000],
  ['Okpa', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'wrap', SOUP_IMG, ['Bambara nut flour', 'Palm oil', 'Uziza', 'Pepper'], '', ['Steamed'], 0, 1800],
  ['Bole', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Ripe & unripe plantain', 'Roasted fish', 'Palm oil pepper sauce'], 'Fresh Fish', ['Roasted'], 0, 6500],
  ['Roasted Yam', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['White yam', 'Palm oil sauce', 'Ugba'], '', ['Roasted'], 0, 3500],
  ['Suya', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Beef', 'Yaji peanut spice', 'Onion', 'Cabbage'], 'Beef', ['Grilled'], 0, 4500],
  ['Kilishi', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'pack', GRILL_IMG, ['Dried spiced beef', 'Peanut paste', 'Ginger', 'Cloves'], 'Beef', ['Smoked'], 0, 5000],
  ['Pepper Soup', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Goat meat or catfish', 'Ehuru', 'Uda', 'Scent leaf', 'Pepper'], 'Goat Meat', ['Peppered'], 0, 6500],
  ['Nigerian Pancakes', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Flour', 'Milk', 'Egg', 'Pepper', 'Onion', 'Sugar'], '', ['Pan-Fried'], 0, 2500],
  ['Fried Plantain', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Ripe plantain', 'Vegetable oil'], '', ['Fried'], 0, 2000],
  ['Boiled Yam and Egg Sauce', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Yam', 'Eggs', 'Tomato', 'Pepper', 'Onion', 'Vegetable oil'], '', ['Boiled'], 0, 4000],
  ['Yam and Vegetable Sauce', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Yam', 'Ugu spinach', 'Smoked fish', 'Palm oil'], 'Smoked Fish', ['Stewed'], 0, 5000],
  ['Beans and Plantain', 'nigerian_foods', 'Other Nigerian meals', 'Nigeria', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Beans porridge', 'Fried plantain'], '', ['Classic'], 0, 4500],

  // ======================== B. OTHER AFRICAN FOODS ========================
  // Ghanaian
  ['Waakye', 'other_african', 'Ghanaian', 'Ghana', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Black-eyed peas', 'Sorghum leaves', 'Shito', 'Plantain'], '', ['Traditional'], 0, 6000],
  ['Banku', 'other_african', 'Ghanaian', 'Ghana', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Corn dough', 'Cassava dough', 'Tilapia', 'Pepper sauce'], 'Tilapia', ['With Tilapia'], 0, 7500],
  ['Kenkey', 'other_african', 'Ghanaian', 'Ghana', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Fermented corn dough', 'Fried fish', 'Shito'], 'Fresh Fish', ['Steamed'], 0, 6500],
  ['Red Red', 'other_african', 'Ghanaian', 'Ghana', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Black-eyed peas stew', 'Palm oil', 'Fried plantain'], '', ['Stewed'], 0, 5500],
  ['Fufu and Light Soup', 'other_african', 'Ghanaian', 'Ghana', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Cassava-plantain fufu', 'Goat meat tomato light soup'], 'Goat Meat', ['Traditional'], 0, 7500],
  ['Ghanaian Jollof', 'other_african', 'Ghanaian', 'Ghana', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Jasmine rice', 'Tomato stew', 'Spices', 'Chicken'], 'Chicken', ['Classic'], 0, 6500],
  ['Kelewele', 'other_african', 'Ghanaian', 'Ghana', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Ripe plantain', 'Ginger', 'Cloves', 'Cayenne'], '', ['Spiced Fried'], 0, 3000],

  // East African
  ['Ugali', 'other_african', 'East African', 'Kenya', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['White cornmeal', 'Sukuma wiki', 'Beef stew'], 'Beef', ['Traditional'], 0, 5500],
  ['Nyama Choma', 'other_african', 'East African', 'Kenya', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Charcoal-grilled goat/beef', 'Kachumbari'], 'Goat Meat', ['Grilled'], 0, 9500],
  ['Kenyan Pilau', 'other_african', 'East African', 'Kenya', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Basmati rice', 'Beef', 'Cumin', 'Cardamom', 'Cloves', 'Cinnamon'], 'Beef', ['Spiced'], 0, 7000],
  ['Chapati', 'other_african', 'East African', 'Kenya', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Wheat flour', 'Ghee/Oil', 'Salt'], '', ['Pan-Grilled'], 0, 2000],
  ['Injera', 'other_african', 'East African', 'Ethiopia', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Teff flour', 'Lentil/Beef wat'], '', ['Fermented'], 0, 6000],
  ['Doro Wat', 'other_african', 'East African', 'Ethiopia', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Chicken', 'Berbere spice', 'Onion', 'Boiled egg', 'Niter kibbeh'], 'Chicken', ['Stewed'], 0, 8000],
  ['Ethiopian Tibs', 'other_african', 'East African', 'Ethiopia', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Sauteed beef/lamb', 'Onion', 'Rosemary', 'Jalapeno'], 'Beef', ['Pan-Seared'], 0, 8500],
  ['Ethiopian Shiro', 'other_african', 'East African', 'Ethiopia', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Chickpea flour', 'Berbere', 'Garlic', 'Injera'], '', ['Simmered'], 0, 6000],

  // Southern African
  ['Pap', 'other_african', 'Southern African', 'South Africa', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Maize meal', 'Tomato gravy'], '', ['Traditional'], 0, 3500],
  ['Chakalaka', 'other_african', 'Southern African', 'South Africa', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Baked beans', 'Peppers', 'Carrots', 'Curry spice'], '', ['Spicy Relish'], 0, 3000],
  ['Bobotie', 'other_african', 'Southern African', 'South Africa', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Spiced minced beef', 'Egg custard topping', 'Apricot jam', 'Turmeric'], 'Beef', ['Baked'], 0, 8500],
  ['Bunny Chow', 'other_african', 'Southern African', 'South Africa', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Hollowed bread loaf', 'Lamb or chicken curry'], 'Lamb', ['Durban Style'], 0, 7500],
  ['South African Braai', 'other_african', 'Southern African', 'South Africa', 'kitchen', 'prepared_food', 'platter', GRILL_IMG, ['Boerewors', 'Lamb chops', 'Steak', 'Pap', 'Chakalaka'], 'Beef', ['Charcoal Braai'], 0, 14000],
  ['Sadza', 'other_african', 'Southern African', 'Zimbabwe', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['White maize meal', 'Nyama stew'], '', ['Traditional'], 0, 4500],
  ['Zimbabwean Muriwo', 'other_african', 'Southern African', 'Zimbabwe', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Collard greens', 'Peanut butter sauce', 'Tomato'], '', ['Sauteed'], 0, 4000],

  // West and Central African
  ['Senegalese Thieboudienne', 'other_african', 'West & Central African', 'Senegal', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Broken rice', 'Red snapper fish', 'Cassava', 'Carrots', 'Tamarind'], 'Red Snapper', ['Traditional'], 0, 8500],
  ['Mafe', 'other_african', 'West & Central African', 'Senegal', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Beef or chicken', 'Peanut butter', 'Sweet potato', 'Tomato'], 'Beef', ['Peanut Stew'], 0, 7500],
  ['Yassa Chicken', 'other_african', 'West & Central African', 'Senegal', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Marinated chicken', 'Caramelized onion', 'Lemon', 'Mustard'], 'Chicken', ['Grilled & Braised'], 0, 8000],
  ['Attieke', 'other_african', 'West & Central African', 'Ivory Coast', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Fermented cassava couscous', 'Grilled tilapia', 'Pepper tomato'], 'Tilapia', ['With Grilled Fish'], 0, 7500],
  ['Garba', 'other_african', 'West & Central African', 'Ivory Coast', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Attieke', 'Fried tuna', 'Fresh chili', 'Onion'], 'Tuna', ['Street Style'], 0, 6500],
  ['Fufu and Egusi', 'other_african', 'West & Central African', 'West Africa', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Cassava fufu', 'Melon seed soup', 'Assorted meat'], 'Beef', ['Classic'], 0, 7500],
  ['Cameroonian Ndole', 'other_african', 'West & Central African', 'Cameroon', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Bitterleaf', 'Groundnut paste', 'Prawns', 'Beef'], 'Prawns', ['Traditional'], 0, 8500],
  ['Eru', 'other_african', 'West & Central African', 'Cameroon', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Okazi leaves', 'Waterleaf', 'Crayfish', 'Palm oil', 'Cow skin'], 'Beef', ['Traditional'], 0, 8000],
  ['Poulet DG', 'other_african', 'West & Central African', 'Cameroon', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Fried chicken', 'Plantain cubes', 'Bell peppers', 'Carrots'], 'Chicken', ['Stir-Fried'], 0, 9000],
  ['Congolese Pondu', 'other_african', 'West & Central African', 'DR Congo', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Cassava leaves', 'Palm oil', 'Smoked fish', 'Eggplant'], 'Smoked Fish', ['Stewed'], 0, 7000],

  // ======================== C. INTERCONTINENTAL FOODS ========================
  // Italian
  ['Spaghetti Bolognese', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Spaghetti', 'Minced beef ragu', 'Tomato', 'Parmesan'], 'Beef', ['Classic'], 0, 8500],
  ['Carbonara', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Pasta', 'Egg yolk', 'Parmesan', 'Black pepper', 'Bacon/Beef'], '', ['Creamy'], 0, 9000],
  ['Lasagna', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Lasagna sheets', 'Beef ragu', 'Bechamel', 'Mozzarella'], 'Beef', ['Baked'], 0, 10500],
  ['Alfredo Pasta', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Fettuccine', 'Grilled chicken', 'Heavy cream', 'Garlic', 'Parmesan'], 'Chicken', ['Creamy'], 0, 9500],
  ['Penne Arrabbiata', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Penne pasta', 'Garlic', 'Chili tomato sauce', 'Olive oil'], '', ['Spicy'], 0, 7500],
  ['Risotto', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Arborio rice', 'Chicken stock', 'Butter', 'Parmesan', 'Mushrooms'], '', ['Creamy'], 0, 9500],
  ['Margherita Pizza', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'box', GRILL_IMG, ['Pizza dough', 'Tomato passata', 'Mozzarella', 'Fresh basil'], '', ['Stone-Baked'], 0, 8500],
  ['Pepperoni Pizza', 'intercontinental', 'Italian', 'Italy', 'kitchen', 'prepared_food', 'box', GRILL_IMG, ['Pizza dough', 'Tomato sauce', 'Mozzarella', 'Beef pepperoni'], 'Beef', ['Stone-Baked'], 0, 10500],

  // Chinese & Asian
  ['Chicken Fried Rice', 'intercontinental', 'Chinese & Asian', 'China', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Jasmine rice', 'Chicken', 'Soy sauce', 'Egg', 'Spring onion'], 'Chicken', ['Wok-Fried'], 0, 7500],
  ['Vegetable Fried Rice', 'intercontinental', 'Chinese & Asian', 'China', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice', 'Carrots', 'Peas', 'Sweet corn', 'Soy sauce'], '', ['Wok-Fried'], 0, 5500],
  ['Sweet and Sour Chicken', 'intercontinental', 'Chinese & Asian', 'China', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Crispy chicken', 'Pineapple', 'Bell peppers', 'Sweet & sour glaze'], 'Chicken', ['Wok-Tossed'], 0, 8500],
  ['Kung Pao Chicken', 'intercontinental', 'Chinese & Asian', 'China', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Diced chicken', 'Peanuts', 'Chili', 'Soy glaze'], 'Chicken', ['Wok-Tossed'], 0, 9000],
  ['Stir-Fried Noodles', 'intercontinental', 'Chinese & Asian', 'China', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Egg noodles', 'Vegetables', 'Soy sauce', 'Sesame oil'], '', ['Wok-Fried'], 0, 6500],
  ['Chow Mein', 'intercontinental', 'Chinese & Asian', 'China', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Crispy noodles', 'Chicken/Beef', 'Cabbage', 'Oyster sauce'], 'Chicken', ['Wok-Tossed'], 0, 8000],
  ['Sushi', 'intercontinental', 'Chinese & Asian', 'Japan', 'kitchen', 'prepared_food', 'platter', GRILL_IMG, ['Sushi rice', 'Salmon/Tuna', 'Nori seaweed', 'Avocado'], 'Salmon', ['Fresh Roll'], 0, 14500],
  ['Ramen', 'intercontinental', 'Chinese & Asian', 'Japan', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Wheat noodles', 'Rich broth', 'Soft-boiled egg', 'Chicken/Beef'], 'Chicken', ['Broth'], 0, 9500],
  ['Thai Curry', 'intercontinental', 'Chinese & Asian', 'Thailand', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Coconut milk', 'Red or green curry paste', 'Chicken/Prawns', 'Jasmine rice'], 'Chicken', ['Red / Green'], 0, 9500],
  ['Pad Thai', 'intercontinental', 'Chinese & Asian', 'Thailand', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Rice noodles', 'Prawns/Chicken', 'Tamarind', 'Crushed peanuts', 'Lime'], 'Prawns', ['Wok-Fried'], 0, 9500],

  // Indian
  ['Chicken Biryani', 'intercontinental', 'Indian', 'India', 'kitchen', 'prepared_food', 'plate', RICE_IMG, ['Basmati rice', 'Marinated chicken', 'Saffron', 'Yogurt', 'Garam masala'], 'Chicken', ['Dum Style'], 0, 9000],
  ['Butter Chicken', 'intercontinental', 'Indian', 'India', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Chicken tikka', 'Butter tomato gravy', 'Cream', 'Fenugreek'], 'Chicken', ['Rich Curry'], 0, 9000],
  ['Chicken Tikka Masala', 'intercontinental', 'Indian', 'India', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Charred chicken', 'Spiced tomato cream curry'], 'Chicken', ['Curry'], 0, 9000],
  ['Vegetable Curry', 'intercontinental', 'Indian', 'India', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Mixed vegetables', 'Onion tomato masala', 'Turmeric', 'Cumin'], '', ['Vegan'], 0, 6500],
  ['Naan', 'intercontinental', 'Indian', 'India', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Wheat flour', 'Yogurt', 'Butter/Garlic'], '', ['Garlic / Butter'], 0, 1800],
  ['Samosa', 'intercontinental', 'Indian', 'India', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Pastry', 'Spiced potato & peas or minced beef'], '', ['Deep-Fried'], 0, 2500],
  ['Tandoori Chicken', 'intercontinental', 'Indian', 'India', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Chicken', 'Yogurt', 'Tandoori masala', 'Lemon'], 'Chicken', ['Roasted'], 0, 8500],

  // Continental & European
  ['Grilled Chicken', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Chicken breast/quarter', 'Herbs', 'Garlic', 'Herb jus'], 'Chicken', ['Grilled'], 0, 8500],
  ['Grilled Fish', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Fresh fish fillet', 'Lemon butter', 'Herbs'], 'Croaker', ['Grilled'], 0, 10500],
  ['Mashed Potatoes', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Irish potatoes', 'Butter', 'Cream', 'Nutmeg'], '', ['Whipped'], 0, 3500],
  ['Roast Potatoes', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Potatoes', 'Rosemary', 'Garlic', 'Olive oil'], '', ['Roasted'], 0, 3500],
  ['Chicken Schnitzel', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Breaded chicken fillet', 'Lemon', 'Fries'], 'Chicken', ['Pan-Fried'], 0, 8500],
  ['Beef Steak', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Prime beef cut', 'Garlic butter', 'Peppercorn sauce'], 'Beef', ['Pan-Seared'], 0, 16000],
  ['Chicken Cordon Bleu', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Chicken breast', 'Cheese', 'Turkey ham', 'Breadcrumbs'], 'Chicken', ['Baked'], 0, 10500],
  ["Shepherd's Pie", 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Minced lamb/beef', 'Vegetables', 'Gravy', 'Baked mash topping'], 'Lamb', ['Baked'], 0, 9500],
  ['Fish and Chips', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Battered fish fillet', 'Potato chips', 'Tartar sauce'], 'Hake', ['Crispy Fried'], 0, 9000],
  ['Beef Stroganoff', 'intercontinental', 'Continental & European', 'Europe', 'kitchen', 'prepared_food', 'plate', SOUP_IMG, ['Beef strips', 'Mushrooms', 'Sour cream sauce', 'Pasta/Rice'], 'Beef', ['Simmered'], 0, 11000],

  // American
  ['Beef Burger', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Brioche bun', 'Beef patty', 'Lettuce', 'Tomato', 'Burger sauce'], 'Beef', ['Grilled'], 0, 7000],
  ['Chicken Burger', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Brioche bun', 'Crispy/Grilled chicken', 'Slaw', 'Mayo'], 'Chicken', ['Crispy / Grilled'], 0, 6500],
  ['Cheeseburger', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Beef patty', 'Cheddar cheese', 'Bun', 'Pickles'], 'Beef', ['Grilled'], 0, 7500],
  ['Hot Dogs', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Frankfurter sausage', 'Hot dog roll', 'Mustard', 'Ketchup'], 'Beef', ['Grilled'], 0, 4000],
  ['Chicken Wings', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Chicken wings', 'BBQ or Buffalo glaze'], 'Chicken', ['BBQ / Peppered'], 0, 6500],
  ['BBQ Ribs', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Pork or beef ribs', 'Hickory BBQ glaze'], 'Pork', ['Slow-Roasted'], 0, 15000],
  ['Fried Chicken', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Spiced crispy chicken pieces'], 'Chicken', ['Southern Fried'], 0, 6000],
  ['Club Sandwich', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Toasted bread', 'Chicken', 'Egg', 'Bacon/Beef', 'Lettuce', 'Fries'], 'Chicken', ['Triple-Decker'], 0, 6500],
  ['Pancakes', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Flour', 'Milk', 'Egg', 'Maple syrup', 'Butter'], '', ['Griddle Stack'], 0, 4500],
  ['French Fries', 'intercontinental', 'American', 'USA', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Potatoes', 'Salt'], '', ['Crispy Fried'], 0, 2500],

  // ======================== D. BREAKFAST & LIGHT MEALS ========================
  ['Bread and Omelette', 'breakfast_light', 'Breakfast Specials', 'Global', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Bread', 'Eggs', 'Onion', 'Pepper', 'Tomato'], '', ['Pan-Cooked'], 0, 3500],
  ['English Breakfast', 'breakfast_light', 'Breakfast Specials', 'Europe', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Eggs', 'Sausage', 'Baked beans', 'Toast', 'Grilled tomato', 'Mushrooms'], 'Beef', ['Full Platter'], 0, 7500],
  ['Nigerian Breakfast', 'breakfast_light', 'Breakfast Specials', 'Nigeria', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Yam or Plantain', 'Egg sauce', 'Akara or Moi Moi', 'Pap/Tea'], '', ['Traditional Combo'], 0, 6000],
  ['Scrambled Eggs', 'breakfast_light', 'Eggs & Toast', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Eggs', 'Butter', 'Milk', 'Seasoning'], '', ['Soft-Cooked'], 0, 2500],
  ['Boiled Eggs', 'breakfast_light', 'Eggs & Toast', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Eggs'], '', ['Boiled'], 0, 1500],
  ['Fried Eggs', 'breakfast_light', 'Eggs & Toast', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Eggs', 'Oil', 'Salt'], '', ['Sunny / Over-Easy'], 0, 2000],
  ['Toasted Bread', 'breakfast_light', 'Eggs & Toast', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Sliced bread', 'Butter/Jam'], '', ['Toasted'], 0, 1500],
  ['French Toast', 'breakfast_light', 'Eggs & Toast', 'Europe', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Brioche bread', 'Egg custard', 'Cinnamon', 'Syrup'], '', ['Pan-Fried'], 0, 4000],
  ['Oatmeal', 'breakfast_light', 'Cereals & Pap', 'Global', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Rolled oats', 'Milk', 'Honey', 'Fruit'], '', ['Hot Bowl'], 0, 3000],
  ['Custard', 'breakfast_light', 'Cereals & Pap', 'Nigeria', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Custard powder', 'Milk', 'Sugar'], '', ['Hot Bowl'], 0, 2000],
  ['Pap and Akara', 'breakfast_light', 'Cereals & Pap', 'Nigeria', 'kitchen', 'prepared_food', 'combo', SOUP_IMG, ['Ogi corn pap', 'Fried bean cakes'], '', ['Classic Combo'], 0, 3000],
  ['Pap and Moi Moi', 'breakfast_light', 'Cereals & Pap', 'Nigeria', 'kitchen', 'prepared_food', 'combo', SOUP_IMG, ['Ogi corn pap', 'Steamed bean pudding'], '', ['Classic Combo'], 0, 3500],
  ['Yam and Egg Sauce', 'breakfast_light', 'Breakfast Specials', 'Nigeria', 'kitchen', 'prepared_food', 'plate', GRILL_IMG, ['Boiled yam', 'Tomato egg sauce'], '', ['Boiled'], 0, 4500],
  ['Sandwiches', 'breakfast_light', 'Light Meals', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Bread', 'Chicken/Tuna', 'Lettuce', 'Mayo'], 'Chicken', ['Fresh / Toasted'], 0, 4000],
  ['Shawarma', 'breakfast_light', 'Light Meals', 'Global', 'kitchen', 'prepared_food', 'wrap', GRILL_IMG, ['Flatbread', 'Spiced chicken or beef', 'Sausage', 'Garlic sauce', 'Cabbage'], 'Chicken', ['Grilled Wrap'], 0, 4500],
  ['Wraps', 'breakfast_light', 'Light Meals', 'Global', 'kitchen', 'prepared_food', 'wrap', GRILL_IMG, ['Tortilla wrap', 'Grilled chicken', 'Greens', 'Sauce'], 'Chicken', ['Grilled'], 0, 5000],
  ['Salads', 'breakfast_light', 'Light Meals', 'Global', 'kitchen', 'prepared_food', 'bowl', RICE_IMG, ['Lettuce', 'Tomato', 'Cucumber', 'Chicken/Tuna', 'Dressing'], '', ['Caesar / Garden'], 0, 5500],
  ['Fruit Platters', 'breakfast_light', 'Light Meals', 'Global', 'kitchen', 'prepared_food', 'platter', DRINK_JUICE, ['Watermelon', 'Pineapple', 'Pawpaw', 'Grapes', 'Apple'], '', ['Fresh Cut'], 0, 4500],

  // ======================== E. MEAT & POULTRY ========================
  ['Chicken', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Fresh chicken cut', 'Seasoning', 'Pepper'], 'Chicken', MEAT_PREPS, 0, 3500],
  ['Turkey', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Turkey cut', 'Seasoning', 'Pepper'], 'Turkey', MEAT_PREPS, 0, 5000],
  ['Beef', 'meat_poultry', 'Red Meat', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Beef cuts', 'Seasoning', 'Pepper'], 'Beef', MEAT_PREPS, 0, 3500],
  ['Goat Meat', 'meat_poultry', 'Red Meat', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Fresh goat meat', 'Pepper', 'Spices'], 'Goat Meat', MEAT_PREPS, 0, 4500],
  ['Ram Meat', 'meat_poultry', 'Red Meat', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Ram cuts', 'Seasoning', 'Pepper'], 'Ram Meat', MEAT_PREPS, 0, 5000],
  ['Pork', 'meat_poultry', 'Red Meat', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Pork cuts', 'Spices'], 'Pork', MEAT_PREPS, 0, 4500],
  ['Lamb', 'meat_poultry', 'Red Meat', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Lamb chops/shoulder', 'Rosemary', 'Garlic'], 'Lamb', MEAT_PREPS, 0, 8500],
  ['Duck', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Duck breast/leg', 'Herbs'], 'Duck', MEAT_PREPS, 0, 9500],
  ['Guinea Fowl', 'meat_poultry', 'Poultry', 'Nigeria', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Guinea fowl', 'Pepper', 'Spices'], 'Guinea Fowl', MEAT_PREPS, 0, 5500],
  ['Quail', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Whole quail', 'Seasoning'], 'Quail', MEAT_PREPS, 0, 6000],
  ['Snail', 'meat_poultry', 'Bush & Specialty', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Giant African land snail', 'Pepper sauce', 'Onion'], 'Snail', MEAT_PREPS, 0, 6500],
  ['Rabbit', 'meat_poultry', 'Specialty Meat', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Rabbit meat', 'Herbs', 'Pepper'], 'Rabbit', MEAT_PREPS, 0, 7000],
  ['Cow Leg', 'meat_poultry', 'Offals & Cuts', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Cow foot', 'Potash', 'Palm oil', 'Spices'], 'Cow Leg', MEAT_PREPS, 0, 5500],
  ['Cow Skin (Ponmo)', 'meat_poultry', 'Offals & Cuts', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Tender cow skin', 'Pepper sauce'], 'Cow Skin (Ponmo)', MEAT_PREPS, 0, 2500],
  ['Beef Liver', 'meat_poultry', 'Offals & Cuts', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Beef liver', 'Onion', 'Pepper'], 'Beef Liver', MEAT_PREPS, 0, 3500],
  ['Kidney', 'meat_poultry', 'Offals & Cuts', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Beef kidney', 'Pepper', 'Onion'], 'Kidney', MEAT_PREPS, 0, 3500],
  ['Tripe', 'meat_poultry', 'Offals & Cuts', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Shaki tripe', 'Pepper', 'Spices'], 'Tripe', MEAT_PREPS, 0, 4000],
  ['Oxtail', 'meat_poultry', 'Red Meat', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Braised oxtail', 'Pepper', 'Herbs'], 'Oxtail', MEAT_PREPS, 0, 7500],
  ['Chicken Gizzard', 'meat_poultry', 'Poultry', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Chicken gizzards', 'Pepper', 'Onion', 'Plantain'], 'Chicken Gizzard', MEAT_PREPS, 0, 4500],
  ['Chicken Wings', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Chicken wings', 'Spices'], 'Chicken Wings', MEAT_PREPS, 0, 5500],
  ['Chicken Thigh', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Chicken thigh', 'Marinade'], 'Chicken Thigh', MEAT_PREPS, 0, 3500],
  ['Chicken Breast', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Boneless chicken breast', 'Herbs'], 'Chicken Breast', MEAT_PREPS, 0, 4500],
  ['Chicken Drumsticks', 'meat_poultry', 'Poultry', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Chicken drumsticks', 'Seasoning'], 'Chicken Drumsticks', MEAT_PREPS, 0, 4000],

  // ======================== F. FISH & SEAFOOD ========================
  ['Tilapia', 'fish_seafood', 'Freshwater Fish', 'Nigeria', 'kitchen', 'prepared_food', 'whole', GRILL_IMG, ['Whole tilapia fish', 'Lemon', 'Pepper', 'Spices'], 'Tilapia', FISH_PREPS, 0, 8500],
  ['Catfish', 'fish_seafood', 'Freshwater Fish', 'Nigeria', 'kitchen', 'prepared_food', 'whole', GRILL_IMG, ['Live catfish', 'Scent leaf', 'Pepper', 'Bole/Yam'], 'Catfish', FISH_PREPS, 0, 11500],
  ['Croaker', 'fish_seafood', 'Ocean Fish', 'Nigeria', 'kitchen', 'prepared_food', 'whole', GRILL_IMG, ['Whole croaker fish', 'Chili garlic marinade'], 'Croaker', FISH_PREPS, 0, 12000],
  ['Titus / Mackerel', 'fish_seafood', 'Ocean Fish', 'Nigeria', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Atlantic mackerel', 'Tomato stew/Pepper'], 'Mackerel', FISH_PREPS, 0, 3500],
  ['Salmon', 'fish_seafood', 'Premium Fish', 'Global', 'kitchen', 'prepared_food', 'fillet', GRILL_IMG, ['Atlantic salmon fillet', 'Butter', 'Dill', 'Lemon'], 'Salmon', FISH_PREPS, 0, 16500],
  ['Tuna', 'fish_seafood', 'Ocean Fish', 'Global', 'kitchen', 'prepared_food', 'fillet', GRILL_IMG, ['Tuna steak', 'Black pepper', 'Sesame'], 'Tuna', FISH_PREPS, 0, 11000],
  ['Hake', 'fish_seafood', 'Ocean Fish', 'Global', 'kitchen', 'prepared_food', 'fillet', GRILL_IMG, ['Panla hake fillet', 'Lemon'], 'Hake', FISH_PREPS, 0, 6000],
  ['Red Snapper', 'fish_seafood', 'Ocean Fish', 'West Africa', 'kitchen', 'prepared_food', 'whole', GRILL_IMG, ['Red snapper', 'Herbs', 'Pepper'], 'Red Snapper', FISH_PREPS, 0, 13000],
  ['Barracuda', 'fish_seafood', 'Ocean Fish', 'West Africa', 'kitchen', 'prepared_food', 'steak', GRILL_IMG, ['Barracuda steak', 'Pepper sauce'], 'Barracuda', FISH_PREPS, 0, 9500],
  ['Sardine', 'fish_seafood', 'Small Fish', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Fresh or oil sardines'], 'Sardine', FISH_PREPS, 0, 3000],
  ['Stockfish', 'fish_seafood', 'Dried & Smoked', 'Nigeria', 'kitchen', 'prepared_food', 'portion', SOUP_IMG, ['Okporoko cod stockfish'], 'Stockfish', FISH_PREPS, 0, 5000],
  ['Dried Fish', 'fish_seafood', 'Dried & Smoked', 'Nigeria', 'kitchen', 'prepared_food', 'portion', SOUP_IMG, ['Kiln-dried catfish/mangala'], 'Dried Fish', FISH_PREPS, 0, 4000],
  ['Smoked Fish', 'fish_seafood', 'Dried & Smoked', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Smoked mackerel or catfish'], 'Smoked Fish', FISH_PREPS, 0, 4500],
  ['Fresh Fish', 'fish_seafood', 'Freshwater Fish', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Fresh fish cut', 'Pepper soup spices'], 'Fresh Fish', FISH_PREPS, 0, 6500],
  ['Prawns', 'fish_seafood', 'Shellfish', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Jumbo king prawns', 'Garlic butter', 'Chili'], 'Prawns', FISH_PREPS, 0, 14000],
  ['Shrimps', 'fish_seafood', 'Shellfish', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Peeled shrimps', 'Garlic', 'Butter'], 'Shrimps', FISH_PREPS, 0, 9500],
  ['Lobster', 'fish_seafood', 'Shellfish', 'Global', 'kitchen', 'prepared_food', 'whole', GRILL_IMG, ['Whole lobster', 'Garlic herb butter'], 'Lobster', FISH_PREPS, 0, 28000],
  ['Crab', 'fish_seafood', 'Shellfish', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Sea crab', 'Pepper sauce'], 'Crab', FISH_PREPS, 0, 9000],
  ['Crayfish', 'fish_seafood', 'Dried & Smoked', 'Nigeria', 'kitchen', 'ingredient', 'kg', SOUP_IMG, ['Dried ground or whole crayfish'], 'Crayfish', ['Dried', 'Smoked'], 0, 6500],
  ['Squid', 'fish_seafood', 'Molluscs', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Calamari squid rings', 'Garlic', 'Lemon'], 'Squid', FISH_PREPS, 0, 10000],
  ['Octopus', 'fish_seafood', 'Molluscs', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Chargrilled octopus tentacles', 'Olive oil'], 'Octopus', FISH_PREPS, 0, 15000],
  ['Periwinkle', 'fish_seafood', 'Shellfish', 'Nigeria', 'kitchen', 'prepared_food', 'portion', SOUP_IMG, ['Cleaned periwinkle', 'Pepper'], 'Periwinkle', FISH_PREPS, 0, 3500],
  ['Oyster', 'fish_seafood', 'Shellfish', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Fresh oysters', 'Lemon'], 'Oyster', FISH_PREPS, 0, 12000],
  ['Mussels', 'fish_seafood', 'Shellfish', 'Global', 'kitchen', 'prepared_food', 'bowl', SOUP_IMG, ['Steamed mussels', 'Garlic herb broth'], 'Mussels', FISH_PREPS, 0, 12000],

  // ======================== G. DRINKS & BEVERAGES ========================
  ['Bottled Water', 'drinks_beverages', 'Water', 'Global', 'bar', 'beverage', 'bottle', DRINK_SOFT, ['Purified spring water'], '', ['Chilled', 'Ambient'], 0, 500],
  ['Sachet Water', 'drinks_beverages', 'Water', 'Nigeria', 'bar', 'beverage', 'pack', DRINK_SOFT, ['Purified sachet water'], '', ['Chilled'], 0, 300],
  ['Soft Drinks (Assorted)', 'drinks_beverages', 'Soft Drinks', 'Global', 'bar', 'beverage', 'bottle', DRINK_SOFT, ['Carbonated soda'], '', ['Chilled'], 0, 1000],
  ['Coca-Cola', 'drinks_beverages', 'Soft Drinks', 'Global', 'bar', 'beverage', 'bottle', DRINK_SOFT, ['Coca-Cola 35cl/50cl'], '', ['Chilled'], 0, 1000],
  ['Fanta', 'drinks_beverages', 'Soft Drinks', 'Global', 'bar', 'beverage', 'bottle', DRINK_SOFT, ['Fanta Orange 35cl/50cl'], '', ['Chilled'], 0, 1000],
  ['Sprite', 'drinks_beverages', 'Soft Drinks', 'Global', 'bar', 'beverage', 'bottle', DRINK_SOFT, ['Sprite Lemon-Lime'], '', ['Chilled'], 0, 1000],
  ['Pepsi', 'drinks_beverages', 'Soft Drinks', 'Global', 'bar', 'beverage', 'bottle', DRINK_SOFT, ['Pepsi Cola'], '', ['Chilled'], 0, 1000],
  ['Malt Drinks', 'drinks_beverages', 'Malt & Non-Alcoholic', 'Nigeria', 'bar', 'beverage', 'can', DRINK_SOFT, ['Maltina / Amstel Malta'], '', ['Chilled'], 0, 1500],
  ['Energy Drinks', 'drinks_beverages', 'Energy Drinks', 'Global', 'bar', 'beverage', 'can', DRINK_SOFT, ['Red Bull / Monster / Power Horse'], '', ['Chilled'], 0, 2500],
  ['Fresh Orange Juice', 'drinks_beverages', 'Fresh Juices', 'Global', 'bar', 'beverage', 'glass', DRINK_JUICE, ['Freshly squeezed oranges'], '', ['Fresh Pressed'], 0, 3000],
  ['Pineapple Juice', 'drinks_beverages', 'Fresh Juices', 'Global', 'bar', 'beverage', 'glass', DRINK_JUICE, ['Fresh pineapple'], '', ['Fresh Pressed'], 0, 3000],
  ['Watermelon Juice', 'drinks_beverages', 'Fresh Juices', 'Global', 'bar', 'beverage', 'glass', DRINK_JUICE, ['Fresh watermelon', 'Mint'], '', ['Fresh Pressed'], 0, 2800],
  ['Smoothies', 'drinks_beverages', 'Smoothies & Shakes', 'Global', 'bar', 'beverage', 'glass', DRINK_JUICE, ['Mango', 'Pineapple', 'Banana', 'Yogurt'], '', ['Blended'], 0, 4000],
  ['Milkshakes', 'drinks_beverages', 'Smoothies & Shakes', 'Global', 'bar', 'beverage', 'glass', DRINK_JUICE, ['Ice cream', 'Milk', 'Vanilla/Chocolate/Strawberry'], '', ['Blended'], 0, 4500],
  ['Chapman', 'drinks_beverages', 'Mocktails & Local', 'Nigeria', 'bar', 'beverage', 'glass', DRINK_COCKTAIL, ['Fanta', 'Sprite', 'Grenadine', 'Bitters', 'Cucumber'], '', ['Over Ice'], 0, 3500],
  ['Zobo', 'drinks_beverages', 'Local Drinks', 'Nigeria', 'bar', 'beverage', 'bottle', DRINK_JUICE, ['Hibiscus petals', 'Pineapple', 'Ginger', 'Cloves'], '', ['Chilled'], 0, 2000],
  ['Kunu', 'drinks_beverages', 'Local Drinks', 'Nigeria', 'bar', 'beverage', 'bottle', DRINK_JUICE, ['Millet/Tiger nut', 'Ginger', 'Cloves'], '', ['Chilled'], 0, 2000],
  ['Palm Wine', 'drinks_beverages', 'Local Drinks', 'Nigeria', 'bar', 'beverage', 'bottle', DRINK_WINE, ['Natural tapped palm sap'], '', ['Chilled'], 1, 3500],
  ['Coffee', 'drinks_beverages', 'Hot Beverages', 'Global', 'bar', 'beverage', 'cup', DRINK_SOFT, ['Espresso / Americano / Cappuccino / Latte'], '', ['Hot / Iced'], 0, 2500],
  ['Tea', 'drinks_beverages', 'Hot Beverages', 'Global', 'bar', 'beverage', 'cup', DRINK_SOFT, ['Black / Green / Mint Tea'], '', ['Hot'], 0, 1800],
  ['Hot Chocolate', 'drinks_beverages', 'Hot Beverages', 'Global', 'bar', 'beverage', 'cup', DRINK_SOFT, ['Rich cocoa', 'Steamed milk'], '', ['Hot'], 0, 2500],
  ['Mocktails', 'drinks_beverages', 'Mocktails & Local', 'Global', 'bar', 'beverage', 'glass', DRINK_COCKTAIL, ['Fruit juices', 'Mint', 'Soda', 'Syrups'], '', ['Virgin Mojito'], 0, 4500],
  ['Cocktails', 'drinks_beverages', 'Cocktails', 'Global', 'bar', 'beverage', 'glass', DRINK_COCKTAIL, ['Spirits', 'Mixers', 'Fresh citrus'], '', ['Shaken / Stirred'], 1, 7500],
  ['Beer', 'drinks_beverages', 'Beer & Cider', 'Global', 'bar', 'beverage', 'bottle', DRINK_WINE, ['Lager / Stout (Star, Heineken, Guinness, Trophy)'], '', ['Chilled Bottle'], 1, 2500],
  ['Wine', 'drinks_beverages', 'Wines', 'Global', 'bar', 'beverage', 'bottle', DRINK_WINE, ['Red / White / Rose / Sparkling Wine'], '', ['Glass / Bottle'], 1, 22000],
  ['Spirits', 'drinks_beverages', 'Spirits & Whisky', 'Global', 'bar', 'beverage', 'bottle', DRINK_WINE, ['Whisky / Cognac / Vodka / Gin / Tequila'], '', ['Shot / Bottle'], 1, 45000],

  // ======================== H. DESSERTS & SNACKS ========================
  ['Ice Cream', 'desserts_snacks', 'Frozen Desserts', 'Global', 'kitchen', 'prepared_food', 'scoop', DRINK_JUICE, ['Cream', 'Vanilla / Chocolate / Strawberry'], '', ['Chilled Scoop'], 0, 2500],
  ['Cake', 'desserts_snacks', 'Cakes & Pastries', 'Global', 'kitchen', 'prepared_food', 'slice', GRILL_IMG, ['Flour', 'Butter', 'Sugar', 'Eggs'], '', ['Red Velvet / Vanilla'], 0, 4000],
  ['Cheesecake', 'desserts_snacks', 'Cakes & Pastries', 'Global', 'kitchen', 'prepared_food', 'slice', GRILL_IMG, ['Cream cheese', 'Biscuit crust', 'Berry compote'], '', ['Chilled'], 0, 5500],
  ['Chocolate Cake', 'desserts_snacks', 'Cakes & Pastries', 'Global', 'kitchen', 'prepared_food', 'slice', GRILL_IMG, ['Dark cocoa', 'Flour', 'Ganache'], '', ['Rich Fudge'], 0, 4500],
  ['Fruit Salad', 'desserts_snacks', 'Fresh Desserts', 'Global', 'kitchen', 'prepared_food', 'bowl', DRINK_JUICE, ['Mixed tropical fruits', 'Honey lime'], '', ['Chilled'], 0, 3500],
  ['Puff Puff', 'desserts_snacks', 'Nigerian Snacks', 'Nigeria', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Flour', 'Yeast', 'Sugar', 'Nutmeg'], '', ['Deep-Fried'], 0, 1500],
  ['Chin Chin', 'desserts_snacks', 'Nigerian Snacks', 'Nigeria', 'kitchen', 'prepared_food', 'pack', GRILL_IMG, ['Flour', 'Butter', 'Milk', 'Nutmeg', 'Sugar'], '', ['Crispy Fried'], 0, 2000],
  ['Meat Pie', 'desserts_snacks', 'Savory Pastries', 'Nigeria', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Pastry crust', 'Minced beef', 'Potato', 'Carrots'], 'Beef', ['Baked'], 0, 1800],
  ['Fish Roll', 'desserts_snacks', 'Savory Pastries', 'Nigeria', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Pastry dough', 'Spiced mackerel filling'], 'Mackerel', ['Deep-Fried'], 0, 1500],
  ['Sausage Roll', 'desserts_snacks', 'Savory Pastries', 'Nigeria', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Flaky pastry', 'Beef/Chicken sausage'], '', ['Baked'], 0, 1500],
  ['Doughnuts', 'desserts_snacks', 'Bakery', 'Global', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Yeast dough', 'Glaze / Sugar'], '', ['Glazed / Jam'], 0, 1500],
  ['Cookies', 'desserts_snacks', 'Bakery', 'Global', 'kitchen', 'prepared_food', 'pack', GRILL_IMG, ['Butter', 'Chocolate chips', 'Brown sugar'], '', ['Baked'], 0, 2500],
  ['Brownies', 'desserts_snacks', 'Cakes & Pastries', 'Global', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Chocolate', 'Butter', 'Sugar', 'Eggs'], '', ['Baked Fudge'], 0, 3500],
  ['Waffles', 'desserts_snacks', 'Bakery', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Waffle batter', 'Ice cream / Syrup'], '', ['Golden Crisp'], 0, 4500],
  ['Croissants', 'desserts_snacks', 'Bakery', 'Europe', 'kitchen', 'prepared_food', 'piece', GRILL_IMG, ['Laminated butter pastry'], '', ['Baked'], 0, 2500],
  ['Spring Rolls', 'desserts_snacks', 'Small Chops', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Pastry wrapper', 'Cabbage', 'Carrots', 'Chicken/Beef'], '', ['Crispy Fried'], 0, 2500],
  ['Samosas', 'desserts_snacks', 'Small Chops', 'Global', 'kitchen', 'prepared_food', 'portion', GRILL_IMG, ['Crisp pastry', 'Minced beef or spiced vegetables'], '', ['Crispy Fried'], 0, 2500],
];

// Compact structured beverage seed specification preserving backward compatibility with indices 0..N
interface StructuredBeverageSeed {
  name: string;
  brand: string;
  superCategory: CatalogueSuperCategory;
  subCategory: string;
  country: string;
  unit: string;
  imageUrl: string;
  isAlcoholic: boolean;
  abv: number;
  isFractional: boolean;
  sizeLabel: string;
  bottleVolumeMl: number;
  servingSizeMl: number;
  suggestedPrice: number;
  barcode?: string;
  availableSizes: BeverageSizeVariant[];
  description: string;
}

const STANDARD_SPIRIT_SIZES = (price70: number, price1L: number): BeverageSizeVariant[] => [
  { label: '20cl Pocket Bottle', volumeMl: 200, suggestedPrice: Math.round(price70 * 0.35), isFractional: false, servingSizeMl: 0 },
  { label: '35cl Half Bottle', volumeMl: 350, suggestedPrice: Math.round(price70 * 0.58), isFractional: false, servingSizeMl: 0 },
  { label: '70cl Bottle', volumeMl: 700, suggestedPrice: price70, isFractional: true, servingSizeMl: 35 },
  { label: '75cl Bottle', volumeMl: 750, suggestedPrice: Math.round(price70 * 1.07), isFractional: true, servingSizeMl: 35 },
  { label: '1 Litre Bottle', volumeMl: 1000, suggestedPrice: price1L, isFractional: true, servingSizeMl: 35 },
];

const WINE_SIZES = (price75: number): BeverageSizeVariant[] => [
  { label: '37.5cl Half Bottle', volumeMl: 375, suggestedPrice: Math.round(price75 * 0.55), isFractional: false, servingSizeMl: 0 },
  { label: '75cl Standard Bottle', volumeMl: 750, suggestedPrice: price75, isFractional: true, servingSizeMl: 150 },
  { label: '1.5L Magnum Bottle', volumeMl: 1500, suggestedPrice: Math.round(price75 * 1.95), isFractional: true, servingSizeMl: 150 },
];

const BEER_SIZES = (price33: number, price50: number, price60: number): BeverageSizeVariant[] => [
  { label: '33cl Can / Sleek', volumeMl: 330, suggestedPrice: price33, isFractional: false, servingSizeMl: 0 },
  { label: '50cl Can / Draught', volumeMl: 500, suggestedPrice: price50, isFractional: false, servingSizeMl: 0 },
  { label: '60cl Large Bottle', volumeMl: 600, suggestedPrice: price60, isFractional: false, servingSizeMl: 0 },
];

const SOFT_DRINK_SIZES = (price33: number, price50: number, price1L: number): BeverageSizeVariant[] => [
  { label: '33cl Can / 35cl PET', volumeMl: 330, suggestedPrice: price33, isFractional: false, servingSizeMl: 0 },
  { label: '50cl Bottle', volumeMl: 500, suggestedPrice: price50, isFractional: false, servingSizeMl: 0 },
  { label: '60cl PET Bottle', volumeMl: 600, suggestedPrice: Math.round(price50 * 1.15), isFractional: false, servingSizeMl: 0 },
  { label: '1 Litre Family Bottle', volumeMl: 1000, suggestedPrice: price1L, isFractional: false, servingSizeMl: 0 },
];

const STRUCTURED_BEVERAGE_SEEDS: StructuredBeverageSeed[] = [
  // A. WHISKY & COGNAC
  { name: 'Johnnie Walker Red Label', brand: 'Johnnie Walker', superCategory: 'whisky_cognac', subCategory: 'Blended Scotch Whisky', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 38000, availableSizes: STANDARD_SPIRIT_SIZES(38000, 48000), description: 'Vibrant blended Scotch whisky ideal for neat pours, ice, or whisky cocktails.' },
  { name: 'Johnnie Walker Black Label', brand: 'Johnnie Walker', superCategory: 'whisky_cognac', subCategory: '12 Year Blended Scotch', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 75000, availableSizes: STANDARD_SPIRIT_SIZES(75000, 95000), description: 'Iconic 12-year aged smoky and velvety blended Scotch whisky.' },
  { name: 'Johnnie Walker Gold Label Reserve', brand: 'Johnnie Walker', superCategory: 'whisky_cognac', subCategory: 'Premium Blended Scotch', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 35, suggestedPrice: 115000, availableSizes: STANDARD_SPIRIT_SIZES(115000, 145000), description: 'Rich golden honeyed luxury Scotch reserve for VIP bottle service.' },
  { name: 'Jameson Irish Whiskey', brand: 'Jameson', superCategory: 'whisky_cognac', subCategory: 'Irish Whiskey', country: 'Ireland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 45000, availableSizes: STANDARD_SPIRIT_SIZES(45000, 58000), description: 'Triple-distilled smooth Irish whiskey with vanilla and toasted wood notes.' },
  { name: 'Jameson Black Barrel', brand: 'Jameson', superCategory: 'whisky_cognac', subCategory: 'Irish Whiskey', country: 'Ireland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 68000, availableSizes: STANDARD_SPIRIT_SIZES(68000, 86000), description: 'Double-charred barrel Irish whiskey with spice and butterscotch depth.' },
  { name: "Jack Daniel's Old No. 7", brand: "Jack Daniel's", superCategory: 'whisky_cognac', subCategory: 'Tennessee Whiskey', country: 'USA', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 52000, availableSizes: STANDARD_SPIRIT_SIZES(52000, 68000), description: 'Charcoal-mellowed Tennessee whiskey for shots, mixers, and bottle service.' },
  { name: 'Chivas Regal 12 Year', brand: 'Chivas Regal', superCategory: 'whisky_cognac', subCategory: 'Blended Scotch Whisky', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 65000, availableSizes: STANDARD_SPIRIT_SIZES(65000, 84000), description: '12-year aged Speyside-led blended Scotch whisky.' },
  { name: 'Chivas Regal 18 Year', brand: 'Chivas Regal', superCategory: 'whisky_cognac', subCategory: 'Luxury Scotch Whisky', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 145000, availableSizes: STANDARD_SPIRIT_SIZES(145000, 185000), description: 'Gold Signature 18-year luxury Scotch whisky.' },
  { name: "Ballantine's Finest", brand: "Ballantine's", superCategory: 'whisky_cognac', subCategory: 'Blended Scotch Whisky', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 36000, availableSizes: STANDARD_SPIRIT_SIZES(36000, 46000), description: 'Smooth balanced blended Scotch whisky for everyday bar pours.' },
  { name: 'Glenfiddich 12 Year', brand: 'Glenfiddich', superCategory: 'whisky_cognac', subCategory: 'Single Malt Scotch', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 95000, availableSizes: STANDARD_SPIRIT_SIZES(95000, 120000), description: 'Fruity and oak-matured Speyside single malt Scotch whisky.' },
  { name: 'Glenfiddich 15 Year', brand: 'Glenfiddich', superCategory: 'whisky_cognac', subCategory: 'Single Malt Scotch', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 140000, availableSizes: STANDARD_SPIRIT_SIZES(140000, 175000), description: 'Solera reserve 15-year single malt whisky.' },
  { name: 'Glenfiddich 18 Year', brand: 'Glenfiddich', superCategory: 'whisky_cognac', subCategory: 'Single Malt Scotch', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 220000, availableSizes: STANDARD_SPIRIT_SIZES(220000, 270000), description: 'Small-batch 18-year single malt Scotch whisky for VIP tables.' },
  { name: 'The Glenlivet 12 Year', brand: 'Glenlivet', superCategory: 'whisky_cognac', subCategory: 'Single Malt Scotch', country: 'Scotland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 92000, availableSizes: STANDARD_SPIRIT_SIZES(92000, 118000), description: 'Classic Speyside single malt whisky with citrus and floral balance.' },
  { name: 'Hennessy VS', brand: 'Hennessy', superCategory: 'whisky_cognac', subCategory: 'Cognac', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 88000, availableSizes: STANDARD_SPIRIT_SIZES(88000, 115000), description: 'Signature Hennessy Very Special French Cognac.' },
  { name: 'Hennessy VSOP', brand: 'Hennessy', superCategory: 'whisky_cognac', subCategory: 'Cognac', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 145000, availableSizes: STANDARD_SPIRIT_SIZES(145000, 185000), description: 'Hennessy Privilege VSOP Cognac aged in toasted French oak.' },
  { name: 'Martell VS', brand: 'Martell', superCategory: 'whisky_cognac', subCategory: 'Cognac', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 78000, availableSizes: STANDARD_SPIRIT_SIZES(78000, 99000), description: 'Smooth crystal-clear Martell Very Special Cognac.' },
  { name: 'Martell Blue Swift', brand: 'Martell', superCategory: 'whisky_cognac', subCategory: 'Cognac', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 35, suggestedPrice: 135000, availableSizes: STANDARD_SPIRIT_SIZES(135000, 168000), description: 'VSOP Cognac finished in Bourbon casks.' },

  // B. RED WINES
  { name: 'Cabernet Sauvignon Reserve', brand: 'Global Cellar', superCategory: 'red_wines', subCategory: 'Cabernet Sauvignon', country: 'South Africa / Chile', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 13.5, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 22000, availableSizes: WINE_SIZES(22000), description: 'Full-bodied Cabernet Sauvignon red wine with blackcurrant and oak structure.' },
  { name: 'Merlot', brand: 'Global Cellar', superCategory: 'red_wines', subCategory: 'Merlot', country: 'France / Chile', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 13, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 20000, availableSizes: WINE_SIZES(20000), description: 'Velvety smooth Merlot red wine with ripe plum and cocoa notes.' },
  { name: 'Shiraz / Syrah', brand: 'Global Cellar', superCategory: 'red_wines', subCategory: 'Shiraz', country: 'Australia / South Africa', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 14, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 21000, availableSizes: WINE_SIZES(21000), description: 'Rich peppery Shiraz red wine ideal for grills and steaks.' },
  { name: 'Pinot Noir', brand: 'Global Cellar', superCategory: 'red_wines', subCategory: 'Pinot Noir', country: 'France / USA', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 13, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 26000, availableSizes: WINE_SIZES(26000), description: 'Silky medium-bodied Pinot Noir with cherry and berry aromas.' },
  { name: 'Malbec', brand: 'Global Cellar', superCategory: 'red_wines', subCategory: 'Malbec', country: 'Argentina', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 13.5, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 24000, availableSizes: WINE_SIZES(24000), description: 'Deep Mendoza-style Malbec with dark fruit and spice.' },
  { name: '4th Street Sweet Red Wine', brand: '4th Street', superCategory: 'red_wines', subCategory: 'Sweet Red Wine', country: 'South Africa', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 8, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 12000, availableSizes: WINE_SIZES(12000), description: 'Popular fruity sweet red wine served chilled or ambient.' },
  { name: 'Carlo Rossi California Red', brand: 'Carlo Rossi', superCategory: 'red_wines', subCategory: 'California Red', country: 'USA', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 12, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 15000, availableSizes: WINE_SIZES(15000), description: 'Classic smooth medium-sweet California red wine.' },
  { name: 'Drostdy-Hof Claret Select Red', brand: 'Drostdy-Hof', superCategory: 'red_wines', subCategory: 'Dry Red Wine', country: 'South Africa', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 13, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 16500, availableSizes: WINE_SIZES(16500), description: 'Accessible South African dry red wine.' },

  // C. WHITE WINES
  { name: 'Chardonnay', brand: 'Global Cellar', superCategory: 'white_wines', subCategory: 'Chardonnay', country: 'France / South Africa', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 13, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 22000, availableSizes: WINE_SIZES(22000), description: 'Crisp citrus and subtle vanilla-oak Chardonnay white wine.' },
  { name: 'Sauvignon Blanc', brand: 'Global Cellar', superCategory: 'white_wines', subCategory: 'Sauvignon Blanc', country: 'New Zealand / South Africa', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 12.5, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 23000, availableSizes: WINE_SIZES(23000), description: 'Zesty tropical Sauvignon Blanc served chilled with seafood.' },
  { name: 'Riesling', brand: 'Global Cellar', superCategory: 'white_wines', subCategory: 'Riesling', country: 'Germany', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 11, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 21000, availableSizes: WINE_SIZES(21000), description: 'Aromatic off-dry Riesling white wine with crisp peach notes.' },
  { name: 'Pinot Grigio', brand: 'Global Cellar', superCategory: 'white_wines', subCategory: 'Pinot Grigio', country: 'Italy', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 12, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 21000, availableSizes: WINE_SIZES(21000), description: 'Light Italian Pinot Grigio with green apple refreshment.' },
  { name: 'Robertson Winery Sweet White', brand: 'Robertson Winery', superCategory: 'white_wines', subCategory: 'Sweet White Wine', country: 'South Africa', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 7.5, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 150, suggestedPrice: 13500, availableSizes: WINE_SIZES(13500), description: 'Chilled light natural sweet white wine.' },

  // D. BEER & STOUT
  { name: 'Heineken Lager', brand: 'Heineken', superCategory: 'beer_stout', subCategory: 'Premium Lager', country: 'Netherlands / Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 5, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 2500, availableSizes: BEER_SIZES(1800, 2200, 2500), description: 'Crisp international golden premium lager beer.' },
  { name: 'Guinness Foreign Extra Stout', brand: 'Guinness', superCategory: 'beer_stout', subCategory: 'Stout', country: 'Nigeria / Ireland', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 7.5, isFractional: false, sizeLabel: '60cl Large Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 2500, availableSizes: BEER_SIZES(1800, 2200, 2500), description: 'Bold dark roasted stout brewed for full-bodied flavour.' },
  { name: 'Guinness Smooth', brand: 'Guinness', superCategory: 'beer_stout', subCategory: 'Stout', country: 'Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 6, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 2300, availableSizes: BEER_SIZES(1700, 2100, 2300), description: 'Smooth and creamy refreshment stout.' },
  { name: 'Budweiser', brand: 'Budweiser', superCategory: 'beer_stout', subCategory: 'Lager', country: 'USA / Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 5, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 2400, availableSizes: BEER_SIZES(1700, 2100, 2400), description: 'Beechwood-aged crisp lager beer.' },
  { name: 'Star Lager', brand: 'Star', superCategory: 'beer_stout', subCategory: 'Lager', country: 'Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 5.1, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 2000, availableSizes: BEER_SIZES(1500, 1800, 2000), description: 'Classic Nigerian golden lager beer.' },
  { name: 'Gulder Lager', brand: 'Gulder', superCategory: 'beer_stout', subCategory: 'Lager', country: 'Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 5.2, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 2000, availableSizes: BEER_SIZES(1500, 1800, 2000), description: 'Full-bodied Nigerian amber-gold lager.' },
  { name: 'Trophy Lager', brand: 'Trophy', superCategory: 'beer_stout', subCategory: 'Lager', country: 'Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 5, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 1800, availableSizes: BEER_SIZES(1400, 1600, 1800), description: 'Honourable smooth balanced lager beer.' },
  { name: 'Goldberg Lager', brand: 'Goldberg', superCategory: 'beer_stout', subCategory: 'Lager', country: 'Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 5, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 1800, availableSizes: BEER_SIZES(1400, 1600, 1800), description: 'Rich brewed golden lager.' },
  { name: 'Desperados', brand: 'Desperados', superCategory: 'beer_stout', subCategory: 'Flavoured Beer', country: 'France / Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 5.9, isFractional: false, sizeLabel: '33cl Bottle', bottleVolumeMl: 330, servingSizeMl: 0, suggestedPrice: 2200, availableSizes: BEER_SIZES(2200, 2600, 2900), description: 'Tequila-flavoured golden lager beer.' },
  { name: 'Corona Extra', brand: 'Corona', superCategory: 'beer_stout', subCategory: 'Imported Lager', country: 'Mexico', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 4.5, isFractional: false, sizeLabel: '35.5cl Bottle', bottleVolumeMl: 355, servingSizeMl: 0, suggestedPrice: 3000, availableSizes: [{ label: '33cl Can', volumeMl: 330, suggestedPrice: 2800 }, { label: '35.5cl Bottle', volumeMl: 355, suggestedPrice: 3000 }], description: 'Mexican pale lager traditionally served chilled with lime.' },
  { name: 'Legend Extra Stout', brand: 'Legend', superCategory: 'beer_stout', subCategory: 'Stout', country: 'Nigeria', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 7.5, isFractional: false, sizeLabel: '60cl Bottle', bottleVolumeMl: 600, servingSizeMl: 0, suggestedPrice: 2200, availableSizes: BEER_SIZES(1600, 1900, 2200), description: 'Rich bitter-sweet dark stout.' },

  // E. SOFT DRINKS & MALT
  { name: 'Coca-Cola (Classic)', brand: 'Coca-Cola', superCategory: 'soft_drinks', subCategory: 'Cola & Soda', country: 'Global', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '50cl Bottle', bottleVolumeMl: 500, servingSizeMl: 0, suggestedPrice: 1200, availableSizes: SOFT_DRINK_SIZES(1000, 1200, 2000), description: 'Ice-cold Coca-Cola classic cola refreshment.' },
  { name: 'Pepsi Cola', brand: 'Pepsi', superCategory: 'soft_drinks', subCategory: 'Cola & Soda', country: 'Global', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '50cl Bottle', bottleVolumeMl: 500, servingSizeMl: 0, suggestedPrice: 1000, availableSizes: SOFT_DRINK_SIZES(900, 1000, 1800), description: 'Refreshing chilled Pepsi Cola.' },
  { name: 'Fanta Orange', brand: 'Fanta', superCategory: 'soft_drinks', subCategory: 'Fruit Soda', country: 'Global', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '50cl Bottle', bottleVolumeMl: 500, servingSizeMl: 0, suggestedPrice: 1100, availableSizes: SOFT_DRINK_SIZES(950, 1100, 1900), description: 'Sparkling orange fruit soda.' },
  { name: 'Sprite Lemon-Lime', brand: 'Sprite', superCategory: 'soft_drinks', subCategory: 'Citrus Soda', country: 'Global', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '50cl Bottle', bottleVolumeMl: 500, servingSizeMl: 0, suggestedPrice: 1100, availableSizes: SOFT_DRINK_SIZES(950, 1100, 1900), description: 'Crisp caffeine-free lemon-lime soda.' },
  { name: 'Schweppes Tonic / Bitter Lemon / Chapman', brand: 'Schweppes', superCategory: 'soft_drinks', subCategory: 'Mixers & Soda', country: 'Global', unit: 'can', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '33cl Can', bottleVolumeMl: 330, servingSizeMl: 0, suggestedPrice: 1300, availableSizes: SOFT_DRINK_SIZES(1300, 1500, 2400), description: 'Bar mixers and sparkling bitter lemon / tonic water / mojito cans.' },
  { name: '7Up Lemon Lime', brand: '7Up', superCategory: 'soft_drinks', subCategory: 'Citrus Soda', country: 'Global', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '50cl Bottle', bottleVolumeMl: 500, servingSizeMl: 0, suggestedPrice: 1000, availableSizes: SOFT_DRINK_SIZES(900, 1000, 1800), description: 'Refreshing citrus soda.' },
  { name: 'Mirinda Orange', brand: 'Mirinda', superCategory: 'soft_drinks', subCategory: 'Fruit Soda', country: 'Global', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '50cl Bottle', bottleVolumeMl: 500, servingSizeMl: 0, suggestedPrice: 1000, availableSizes: SOFT_DRINK_SIZES(900, 1000, 1800), description: 'Bright orange fruity carbonated drink.' },
  { name: 'Maltina Classic', brand: 'Maltina', superCategory: 'soft_drinks', subCategory: 'Malt Drinks', country: 'Nigeria', unit: 'can', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '33cl Can', bottleVolumeMl: 330, servingSizeMl: 0, suggestedPrice: 1500, availableSizes: [{ label: '33cl Can / Bottle', volumeMl: 330, suggestedPrice: 1500 }], description: 'Non-alcoholic nourishing Nigerian malt drink.' },
  { name: 'Amstel Malta', brand: 'Amstel Malta', superCategory: 'soft_drinks', subCategory: 'Malt Drinks', country: 'Nigeria', unit: 'can', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '33cl Can', bottleVolumeMl: 330, servingSizeMl: 0, suggestedPrice: 1500, availableSizes: [{ label: '33cl Can / Bottle', volumeMl: 330, suggestedPrice: 1500 }], description: 'Premium low-sugar non-alcoholic malt beverage.' },
  { name: 'Malta Guinness', brand: 'Malta Guinness', superCategory: 'soft_drinks', subCategory: 'Malt Drinks', country: 'Nigeria', unit: 'can', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '33cl Can', bottleVolumeMl: 330, servingSizeMl: 0, suggestedPrice: 1500, availableSizes: [{ label: '33cl Can / Bottle', volumeMl: 330, suggestedPrice: 1500 }], description: 'Rich dark non-alcoholic malt beverage.' },

  // F. SPIRITS (VODKA, GIN, RUM, BRANDY, TEQUILA)
  { name: 'Smirnoff Red Vodka', brand: 'Smirnoff', superCategory: 'spirits_liqueurs', subCategory: 'Vodka', country: 'Global', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 37.5, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 28000, availableSizes: STANDARD_SPIRIT_SIZES(28000, 36000), description: 'Triple-distilled pure grain vodka for shots and cocktails.' },
  { name: 'Absolut Vodka', brand: 'Absolut', superCategory: 'spirits_liqueurs', subCategory: 'Vodka', country: 'Sweden', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 36000, availableSizes: STANDARD_SPIRIT_SIZES(36000, 48000), description: 'Swedish winter wheat vodka.' },
  { name: 'Cîroc Snap Frost Vodka', brand: 'Cîroc', superCategory: 'spirits_liqueurs', subCategory: 'Vodka', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 78000, availableSizes: STANDARD_SPIRIT_SIZES(78000, 98000), description: 'Ultra-premium French grape vodka for VIP lounges.' },
  { name: "Gordon's London Dry Gin", brand: "Gordon's", superCategory: 'spirits_liqueurs', subCategory: 'Gin', country: 'UK', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 24000, availableSizes: STANDARD_SPIRIT_SIZES(24000, 32000), description: 'Crisp juniper-forward London Dry Gin for Gin & Tonic.' },
  { name: 'Bombay Sapphire Gin', brand: 'Bombay Sapphire', superCategory: 'spirits_liqueurs', subCategory: 'Gin', country: 'UK', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 40, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 35, suggestedPrice: 48000, availableSizes: STANDARD_SPIRIT_SIZES(48000, 62000), description: 'Vapour-infused botanical premium London Dry Gin.' },
  { name: 'Bacardi Carta Blanca Rum', brand: 'Bacardi', superCategory: 'spirits_liqueurs', subCategory: 'Rum', country: 'Puerto Rico', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 37.5, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 35, suggestedPrice: 30000, availableSizes: STANDARD_SPIRIT_SIZES(30000, 38000), description: 'Light white rum ideal for Mojitos, Daiquiris, and Pina Coladas.' },
  { name: 'Captain Morgan Spiced Gold', brand: 'Captain Morgan', superCategory: 'spirits_liqueurs', subCategory: 'Rum', country: 'Caribbean', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 35, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 35, suggestedPrice: 29000, availableSizes: STANDARD_SPIRIT_SIZES(29000, 37000), description: 'Smooth vanilla and spiced Caribbean gold rum.' },
  { name: 'St-Rémy Authentic VSOP Brandy', brand: 'St-Rémy', superCategory: 'spirits_liqueurs', subCategory: 'Brandy', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 36, isFractional: true, sizeLabel: '70cl Bottle', bottleVolumeMl: 700, servingSizeMl: 35, suggestedPrice: 26000, availableSizes: STANDARD_SPIRIT_SIZES(26000, 34000), description: 'Classic French grape brandy aged in oak casks.' },
  { name: 'Olmeca Gold Tequila', brand: 'Olmeca', superCategory: 'spirits_liqueurs', subCategory: 'Tequila', country: 'Mexico', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 38, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 35, suggestedPrice: 44000, availableSizes: STANDARD_SPIRIT_SIZES(44000, 56000), description: 'Mexican Reposado gold tequila for shots and Margaritas.' },
  { name: 'José Cuervo Especial Gold', brand: 'José Cuervo', superCategory: 'spirits_liqueurs', subCategory: 'Tequila', country: 'Mexico', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 38, isFractional: true, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 35, suggestedPrice: 42000, availableSizes: STANDARD_SPIRIT_SIZES(42000, 54000), description: 'Blue-agave blend Mexican gold tequila.' },

  // CHAMPAGNE & SPARKLING WINE
  { name: 'Moët & Chandon Brut Impérial', brand: 'Moët & Chandon', superCategory: 'champagne_sparkling', subCategory: 'Champagne', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 12, isFractional: false, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 0, suggestedPrice: 185000, availableSizes: WINE_SIZES(185000), description: 'Iconic luxury French Champagne for celebrations and VIP suites.' },
  { name: 'Veuve Clicquot Yellow Label Brut', brand: 'Veuve Clicquot', superCategory: 'champagne_sparkling', subCategory: 'Champagne', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 12, isFractional: false, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 0, suggestedPrice: 210000, availableSizes: WINE_SIZES(210000), description: 'Prestigious Pinot Noir-led French Brut Champagne.' },
  { name: 'Luc Belaire Luxe Rosé', brand: 'Luc Belaire', superCategory: 'champagne_sparkling', subCategory: 'Sparkling Wine', country: 'France', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 12.5, isFractional: false, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 0, suggestedPrice: 95000, availableSizes: WINE_SIZES(95000), description: 'French sparkling wine popular for lounges and celebrations.' },
  { name: 'André Brut Sparkling Wine', brand: 'André', superCategory: 'champagne_sparkling', subCategory: 'Sparkling Wine', country: 'USA', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: true, abv: 10.5, isFractional: false, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 0, suggestedPrice: 16000, availableSizes: WINE_SIZES(16000), description: 'Crisp celebratory sparkling wine.' },

  // ENERGY DRINKS, WATER & FRUIT JUICES
  { name: 'Red Bull Energy Drink', brand: 'Red Bull', superCategory: 'energy_water_juices', subCategory: 'Energy Drinks', country: 'Austria', unit: 'can', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '25cl Can', bottleVolumeMl: 250, servingSizeMl: 0, suggestedPrice: 2800, availableSizes: [{ label: '25cl Classic Can', volumeMl: 250, suggestedPrice: 2800 }, { label: '35.5cl Large Can', volumeMl: 355, suggestedPrice: 3600 }], description: 'Functional energy drink and spirit mixer.' },
  { name: 'Monster Energy', brand: 'Monster', superCategory: 'energy_water_juices', subCategory: 'Energy Drinks', country: 'USA', unit: 'can', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '50cl Can', bottleVolumeMl: 500, servingSizeMl: 0, suggestedPrice: 2500, availableSizes: [{ label: '50cl Can', volumeMl: 500, suggestedPrice: 2500 }], description: '50cl energy drink refreshment.' },
  { name: 'Eva Table Water', brand: 'Eva', superCategory: 'energy_water_juices', subCategory: 'Water', country: 'Nigeria', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 0, suggestedPrice: 600, availableSizes: [{ label: '50cl Bottle', volumeMl: 500, suggestedPrice: 500 }, { label: '75cl Bottle', volumeMl: 750, suggestedPrice: 600 }, { label: '1.5L Big Bottle', volumeMl: 1500, suggestedPrice: 1200 }], description: 'Pure purified bottled water.' },
  { name: 'Perrier Sparkling Mineral Water', brand: 'Perrier', superCategory: 'energy_water_juices', subCategory: 'Sparkling Water', country: 'France', unit: 'bottle', imageUrl: DRINK_SOFT, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '33cl Glass Bottle', bottleVolumeMl: 330, servingSizeMl: 0, suggestedPrice: 2800, availableSizes: [{ label: '33cl Glass Bottle', volumeMl: 330, suggestedPrice: 2800 }, { label: '75cl Glass Bottle', volumeMl: 750, suggestedPrice: 4800 }], description: 'Natural carbonated French mineral water.' },
  { name: 'Chivita 100% Fruit Juice', brand: 'Chivita', superCategory: 'energy_water_juices', subCategory: 'Fruit Juices', country: 'Nigeria', unit: 'pack', imageUrl: DRINK_JUICE, isAlcoholic: false, abv: 0, isFractional: true, sizeLabel: '1 Litre Pack', bottleVolumeMl: 1000, servingSizeMl: 250, suggestedPrice: 3500, availableSizes: [{ label: '33cl Pack', volumeMl: 330, suggestedPrice: 1400 }, { label: '1 Litre Pack', volumeMl: 1000, suggestedPrice: 3500, isFractional: true, servingSizeMl: 250 }], description: '100% pure orange, pineapple, or apple juice (by pack or chilled glass).' },
  { name: 'Chi Exotic Pineapple & Coconut', brand: 'Chi Exotic', superCategory: 'energy_water_juices', subCategory: 'Fruit Juices', country: 'Nigeria', unit: 'pack', imageUrl: DRINK_JUICE, isAlcoholic: false, abv: 0, isFractional: true, sizeLabel: '1 Litre Pack', bottleVolumeMl: 1000, servingSizeMl: 250, suggestedPrice: 3200, availableSizes: [{ label: '50cl Pack', volumeMl: 500, suggestedPrice: 1800 }, { label: '1 Litre Pack', volumeMl: 1000, suggestedPrice: 3200, isFractional: true, servingSizeMl: 250 }], description: 'Tropical pineapple and coconut fruit nectar.' },

  // COCKTAILS, MOCKTAILS & NON-ALCOHOLIC BEVERAGES
  { name: 'Classic Mojito Cocktail', brand: 'House Bar', superCategory: 'cocktails_mocktails', subCategory: 'Cocktails', country: 'Global', unit: 'glass', imageUrl: DRINK_COCKTAIL, isAlcoholic: true, abv: 11, isFractional: false, sizeLabel: '35cl Highball Glass', bottleVolumeMl: 350, servingSizeMl: 0, suggestedPrice: 7500, availableSizes: [{ label: '35cl Glass', volumeMl: 350, suggestedPrice: 7500 }, { label: '1 Litre Pitcher', volumeMl: 1000, suggestedPrice: 18000 }], description: 'White rum muddled with fresh mint, lime juice, sugar, and soda.' },
  { name: 'Long Island Iced Tea', brand: 'House Bar', superCategory: 'cocktails_mocktails', subCategory: 'Cocktails', country: 'Global', unit: 'glass', imageUrl: DRINK_COCKTAIL, isAlcoholic: true, abv: 20, isFractional: false, sizeLabel: '40cl Tall Glass', bottleVolumeMl: 400, servingSizeMl: 0, suggestedPrice: 9500, availableSizes: [{ label: '40cl Tall Glass', volumeMl: 400, suggestedPrice: 9500 }], description: 'Vodka, gin, rum, tequila, triple sec, lemon, and cola.' },
  { name: 'Virgin Mojito Mocktail', brand: 'House Bar', superCategory: 'cocktails_mocktails', subCategory: 'Mocktails', country: 'Global', unit: 'glass', imageUrl: DRINK_COCKTAIL, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '35cl Highball Glass', bottleVolumeMl: 350, servingSizeMl: 0, suggestedPrice: 4500, availableSizes: [{ label: '35cl Glass', volumeMl: 350, suggestedPrice: 4500 }, { label: '1 Litre Jug', volumeMl: 1000, suggestedPrice: 11000 }], description: 'Refreshing non-alcoholic mint, fresh lime, and sparkling soda mocktail.' },
  { name: 'Signature Chapman Mocktail', brand: 'House Bar', superCategory: 'cocktails_mocktails', subCategory: 'Mocktails', country: 'Nigeria', unit: 'glass', imageUrl: DRINK_COCKTAIL, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '40cl Glass / Mug', bottleVolumeMl: 400, servingSizeMl: 0, suggestedPrice: 4000, availableSizes: [{ label: '40cl Glass', volumeMl: 400, suggestedPrice: 4000 }, { label: '1 Litre Pitcher', volumeMl: 1000, suggestedPrice: 9500 }], description: 'Classic Nigerian citrus Chapman garnished with cucumber and lime.' },
  { name: 'Non-Alcoholic Sparkling Grape', brand: 'Pure Heaven', superCategory: 'cocktails_mocktails', subCategory: 'Non-Alcoholic Wine', country: 'Global', unit: 'bottle', imageUrl: DRINK_WINE, isAlcoholic: false, abv: 0, isFractional: false, sizeLabel: '75cl Bottle', bottleVolumeMl: 750, servingSizeMl: 0, suggestedPrice: 8500, availableSizes: WINE_SIZES(8500), description: 'Zero-alcohol celebratory sparkling white/red grape drink.' },
];

export interface GlobalCatalogueItem {
  id: string;
  code: string;
  name: string;
  brand: string;
  barcode: string;
  sku: string;
  sizeLabel: string;
  bottleVolumeMl: number;
  servingSizeMl: number;
  availableSizes: BeverageSizeVariant[];
  isFractional: boolean;
  abv: number;
  superCategory: CatalogueSuperCategory;
  subCategory: string;
  countryOfOrigin: string;
  departmentType: 'kitchen' | 'bar';
  productType: 'prepared_food' | 'beverage' | 'ingredient';
  defaultUnit: string;
  description: string;
  imageUrl: string;
  ingredients: string[];
  meatFishType: string;
  preparationOptions: string[];
  isAlcoholic: boolean;
  suggestedPrice: number;
  isActive: boolean;
}

function toCodeSlug(name: string, idx: number): string {
  const clean = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28);
  return `CAT_${String(idx + 1).padStart(3, '0')}_${clean}`;
}

const CATALOGUE_SEED_CACHE = new Set<string>();

export async function ensureGlobalCatalogueSeeded(db: DbClient): Promise<void> {
  const totalExpected = RAW_CATALOGUE_SEEDS.length + STRUCTURED_BEVERAGE_SEEDS.length;
  const cacheKey = `${db.dialect}:${process.env.HOSPITALITY_DB_PATH || 'pg'}:${totalExpected}`;
  if (CATALOGUE_SEED_CACHE.has(cacheKey)) {
    return;
  }

  const existing = (await db.prepare(`SELECT code FROM global_food_catalogue`).all()) as Array<{ code: string }>;
  const existingSet = new Set(existing.map((r) => r.code));
  if (existingSet.size >= totalExpected && existingSet.has(`CAT_BEV_${String(RAW_CATALOGUE_SEEDS.length + STRUCTURED_BEVERAGE_SEEDS.length).padStart(3, '0')}`)) {
    CATALOGUE_SEED_CACHE.add(cacheKey);
    return;
  }

  const performSeed = async (targetDb: DbClient) => {
    const now = nowIso();
    for (let i = 0; i < RAW_CATALOGUE_SEEDS.length; i++) {
      const [
        name,
        superCategory,
        subCategory,
        country,
        deptType,
        prodType,
        unit,
        img,
        ingredients,
        meatFishType,
        preps,
        isAlcoholic,
        price,
      ] = RAW_CATALOGUE_SEEDS[i]!;
      const code = toCodeSlug(name, i);
      if (existingSet.has(code)) continue;

      const desc = `${name} (${subCategory} • ${country})${meatFishType ? ` featuring ${meatFishType}` : ''}${preps.length ? ` — Options: ${preps.join(', ')}` : ''}.`;
      await targetDb
        .prepare(
          `INSERT INTO global_food_catalogue
           (id, code, name, super_category, sub_category, country_of_origin, department_type, product_type, default_unit,
            description, image_url, ingredients_json, meat_fish_type, preparation_options_json, is_alcoholic, suggested_price, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          `gcat_${String(i + 1).padStart(3, '0')}`,
          code,
          name,
          superCategory,
          subCategory,
          country,
          deptType,
          prodType,
          unit,
          desc,
          img,
          JSON.stringify(ingredients),
          meatFishType,
          JSON.stringify(preps),
          isAlcoholic,
          price,
          now,
          now
        );
    }

    for (let j = 0; j < STRUCTURED_BEVERAGE_SEEDS.length; j++) {
      const item = STRUCTURED_BEVERAGE_SEEDS[j]!;
      const seq = RAW_CATALOGUE_SEEDS.length + j + 1;
      const cleanName = item.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24);
      const code = `CAT_BEV_${String(seq).padStart(3, '0')}_${cleanName}`;
      if (existingSet.has(code)) continue;

      const sizeLabels = item.availableSizes.map((s) => s.label);
      await targetDb
        .prepare(
          `INSERT INTO global_food_catalogue
           (id, code, name, super_category, sub_category, country_of_origin, department_type, product_type, default_unit,
            description, image_url, ingredients_json, meat_fish_type, preparation_options_json, is_alcoholic, suggested_price,
            brand, barcode, sku, size_label, bottle_volume_ml, serving_size_ml, available_sizes_json, is_fractional, abv,
            is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'bar', 'beverage', ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          `gcat_bev_${String(j + 1).padStart(3, '0')}`,
          code,
          item.name,
          item.superCategory,
          item.subCategory,
          item.country,
          item.unit,
          item.description,
          item.imageUrl,
          JSON.stringify([item.brand, item.subCategory, ...sizeLabels]),
          JSON.stringify(['Chilled', 'Ice Bucket', 'Single Shot / Glass', 'Neat'].filter((v) => item.isAlcoholic || v === 'Chilled')),
          item.isAlcoholic ? 1 : 0,
          item.suggestedPrice,
          item.brand,
          item.barcode || '',
          `BEV-${String(j + 1).padStart(3, '0')}`,
          item.sizeLabel,
          item.bottleVolumeMl,
          item.servingSizeMl,
          JSON.stringify(item.availableSizes),
          item.isFractional ? 1 : 0,
          item.abv,
          now,
          now
        );
    }
  };

  if (db.dialect === 'postgres' && db.rlsContext !== 'platform') {
    const { withPlatformAdminTransaction } = await import('@/lib/db/client');
    await withPlatformAdminTransaction('system_catalogue_seed', performSeed).catch(() => {});
  } else {
    await performSeed(db);
  }
  CATALOGUE_SEED_CACHE.add(cacheKey);
}

export function hydrateCatalogueRow(row: Record<string, unknown>): GlobalCatalogueItem {
  return {
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
    brand: String(row.brand || ''),
    barcode: String(row.barcode || ''),
    sku: String(row.sku || ''),
    sizeLabel: String(row.size_label || ''),
    bottleVolumeMl: Number(row.bottle_volume_ml || 0),
    servingSizeMl: Number(row.serving_size_ml || 0),
    availableSizes: safeJsonParse<BeverageSizeVariant[]>(row.available_sizes_json, []),
    isFractional: Number(row.is_fractional || 0) === 1,
    abv: Number(row.abv || 0),
    superCategory: String(row.super_category) as CatalogueSuperCategory,
    subCategory: String(row.sub_category),
    countryOfOrigin: String(row.country_of_origin || 'Global'),
    departmentType: row.department_type === 'bar' ? 'bar' : 'kitchen',
    productType: (row.product_type as 'prepared_food' | 'beverage' | 'ingredient') || 'prepared_food',
    defaultUnit: String(row.default_unit || 'plate'),
    description: String(row.description || ''),
    imageUrl: String(row.image_url || ''),
    ingredients: safeJsonParse<string[]>(row.ingredients_json, []),
    meatFishType: String(row.meat_fish_type || ''),
    preparationOptions: safeJsonParse<string[]>(row.preparation_options_json, []),
    isAlcoholic: Number(row.is_alcoholic || 0) === 1,
    suggestedPrice: Number(row.suggested_price || 0),
    isActive: Number(row.is_active ?? 1) === 1,
  };
}

export async function searchGlobalCatalogue(
  db: DbClient,
  filters?: {
    q?: string;
    superCategory?: string;
    subCategory?: string;
    departmentType?: 'kitchen' | 'bar';
    productType?: 'prepared_food' | 'beverage' | 'ingredient';
    brand?: string;
    barcode?: string;
    isAlcoholic?: boolean;
    country?: string;
    ingredient?: string;
    meatFish?: string;
    preparation?: string;
    includeInactive?: boolean;
    limit?: number;
    offset?: number;
  }
): Promise<GlobalCatalogueItem[]> {
  await ensureGlobalCatalogueSeeded(db);

  const clauses: string[] = [];
  const args: unknown[] = [];

  if (!filters?.includeInactive) {
    clauses.push('is_active = 1');
  }
  if (filters?.superCategory) {
    if (filters.superCategory === 'drinks_all') {
      clauses.push(`(department_type = 'bar' OR product_type = 'beverage')`);
    } else {
      clauses.push('super_category = ?');
      args.push(filters.superCategory);
    }
  }
  if (filters?.departmentType) {
    clauses.push('department_type = ?');
    args.push(filters.departmentType);
  }
  if (filters?.productType) {
    clauses.push('product_type = ?');
    args.push(filters.productType);
  }
  if (filters?.brand) {
    clauses.push('LOWER(brand) = ?');
    args.push(filters.brand.toLowerCase());
  }
  if (filters?.barcode) {
    clauses.push('barcode = ?');
    args.push(filters.barcode);
  }
  if (typeof filters?.isAlcoholic === 'boolean') {
    clauses.push('is_alcoholic = ?');
    args.push(filters.isAlcoholic ? 1 : 0);
  }
  if (filters?.subCategory) {
    clauses.push('LOWER(sub_category) = ?');
    args.push(filters.subCategory.toLowerCase());
  }
  if (filters?.country) {
    clauses.push('LOWER(country_of_origin) = ?');
    args.push(filters.country.toLowerCase());
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = (await db
    .prepare(`SELECT * FROM global_food_catalogue ${where} ORDER BY super_category ASC, sub_category ASC, name ASC`)
    .all(...args)) as Array<Record<string, unknown>>;

  let items = rows.map(hydrateCatalogueRow);

  const q = (filters?.q || '').trim().toLowerCase();
  const ingFilter = (filters?.ingredient || '').trim().toLowerCase();
  const mfFilter = (filters?.meatFish || '').trim().toLowerCase();
  const prepFilter = (filters?.preparation || '').trim().toLowerCase();

  if (q) {
    items = items.filter((item) => {
      const hay = [
        item.name,
        item.brand,
        item.barcode,
        item.sizeLabel,
        item.subCategory,
        item.countryOfOrigin,
        item.meatFishType,
        item.description,
        ...item.ingredients,
        ...item.preparationOptions,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }
  if (ingFilter) {
    items = items.filter((item) => item.ingredients.some((i) => i.toLowerCase().includes(ingFilter)));
  }
  if (mfFilter) {
    items = items.filter(
      (item) =>
        item.meatFishType.toLowerCase().includes(mfFilter) ||
        item.name.toLowerCase().includes(mfFilter) ||
        item.ingredients.some((i) => i.toLowerCase().includes(mfFilter))
    );
  }
  if (prepFilter) {
    items = items.filter((item) => item.preparationOptions.some((p) => p.toLowerCase().includes(prepFilter)));
  }

  if (typeof filters?.offset === 'number' || typeof filters?.limit === 'number') {
    const start = Math.max(0, Number(filters?.offset || 0));
    const lim = Math.max(1, Math.min(200, Number(filters?.limit || 100)));
    items = items.slice(start, start + lim);
  }

  return items;
}

export async function createOrUpdateGlobalCatalogueItem(
  db: DbClient,
  input: {
    id?: string;
    name: string;
    superCategory: CatalogueSuperCategory;
    subCategory: string;
    countryOfOrigin: string;
    departmentType: 'kitchen' | 'bar';
    productType?: 'prepared_food' | 'beverage' | 'ingredient';
    defaultUnit?: string;
    description?: string;
    imageUrl?: string;
    ingredients?: string[];
    meatFishType?: string;
    preparationOptions?: string[];
    isAlcoholic?: boolean;
    suggestedPrice?: number;
    isActive?: boolean;
    actorUserId: string;
  }
): Promise<GlobalCatalogueItem> {
  if (!input.name.trim() || !input.subCategory.trim()) {
    throw new DomainError('Catalogue item name and sub-category are required.', 400);
  }
  const now = nowIso();
  const id = input.id || newId('gcat');
  const code = `CAT_${id.toUpperCase().slice(-8)}_${input.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 16)}`;

  const existing = input.id
    ? ((await db.prepare(`SELECT id FROM global_food_catalogue WHERE id = ?`).get(input.id)) as { id: string } | undefined)
    : undefined;

  if (existing) {
    await db
      .prepare(
        `UPDATE global_food_catalogue
         SET name = ?, super_category = ?, sub_category = ?, country_of_origin = ?, department_type = ?,
             product_type = ?, default_unit = ?, description = ?, image_url = ?, ingredients_json = ?,
             meat_fish_type = ?, preparation_options_json = ?, is_alcoholic = ?, suggested_price = ?, is_active = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.name.trim(),
        input.superCategory,
        input.subCategory.trim(),
        input.countryOfOrigin.trim() || 'Global',
        input.departmentType,
        input.productType || (input.departmentType === 'bar' ? 'beverage' : 'prepared_food'),
        input.defaultUnit || 'plate',
        input.description || '',
        input.imageUrl || (input.departmentType === 'bar' ? DRINK_SOFT : RICE_IMG),
        JSON.stringify(input.ingredients || []),
        input.meatFishType || '',
        JSON.stringify(input.preparationOptions || []),
        input.isAlcoholic ? 1 : 0,
        Number(input.suggestedPrice || 0),
        input.isActive === false ? 0 : 1,
        now,
        existing.id
      );
  } else {
    await db
      .prepare(
        `INSERT INTO global_food_catalogue
         (id, code, name, super_category, sub_category, country_of_origin, department_type, product_type, default_unit,
          description, image_url, ingredients_json, meat_fish_type, preparation_options_json, is_alcoholic, suggested_price, is_active, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        code,
        input.name.trim(),
        input.superCategory,
        input.subCategory.trim(),
        input.countryOfOrigin.trim() || 'Global',
        input.departmentType,
        input.productType || (input.departmentType === 'bar' ? 'beverage' : 'prepared_food'),
        input.defaultUnit || 'plate',
        input.description || '',
        input.imageUrl || (input.departmentType === 'bar' ? DRINK_SOFT : RICE_IMG),
        JSON.stringify(input.ingredients || []),
        input.meatFishType || '',
        JSON.stringify(input.preparationOptions || []),
        input.isAlcoholic ? 1 : 0,
        Number(input.suggestedPrice || 0),
        input.isActive === false ? 0 : 1,
        input.actorUserId,
        now,
        now
      );
  }

  const saved = (await db.prepare(`SELECT * FROM global_food_catalogue WHERE id = ?`).get(id)) as Record<string, unknown>;
  return hydrateCatalogueRow(saved);
}

/**
 * Adopts selected global catalogue item(s) into a specific business's private menu.
 * Never alters the global catalogue or leaks across businesses.
 */
export async function adoptCatalogueItemsForBusiness(
  db: DbClient,
  params: {
    businessId: string;
    branchId: string;
    departmentId: string;
    allowDepartmentMismatch?: boolean;
    actorUserId?: string | null;
    selections: Array<{
      catalogueId: string;
      sellingPrice: number;
      purchasePrice?: number;
      customName?: string;
      description?: string;
      imageUrl?: string;
      preparationMethod?: string;
      prepTimeMinutes?: number;
      isMenuScheduled?: boolean;
      dailyStockLimit?: number;
      openingQty?: number;
      minStockLevel?: number;
      supplierId?: string | null;
      barcode?: string;
      expiryDate?: string;
      storageLocation?: string;
      sizeLabel?: string;
      bottleVolumeMl?: number;
      servingSizeMl?: number;
      isFractional?: boolean;
      isPopular?: boolean;
    }>;
  }
) {
  await ensureGlobalCatalogueSeeded(db);

  const dept = (await db
    .prepare(`SELECT id, branch_id, type, name FROM departments WHERE id = ? AND business_id = ?`)
    .get(params.departmentId, params.businessId)) as
    | { id: string; branch_id: string; type: string; name: string }
    | undefined;
  if (!dept) {
    throw new DomainError('Target department not found for this business.', 404);
  }
  if (params.branchId && String(dept.branch_id) !== params.branchId) {
    throw new DomainError('Target department does not belong to the requested branch.', 400, 'BRANCH_MISMATCH');
  }

  const createdIds: string[] = [];
  const now = nowIso();
  const isBarTargetDept = String(dept.type).toLowerCase() === 'bar';

  for (const sel of params.selections) {
    const catRow = (await db
      .prepare(`SELECT * FROM global_food_catalogue WHERE id = ? AND is_active = 1`)
      .get(sel.catalogueId)) as Record<string, unknown> | undefined;
    if (!catRow) continue;

    const cat = hydrateCatalogueRow(catRow);
    // Prevent accidentally assigning kitchen prepared food items into a bar department unless explicitly overridden
    if (!params.allowDepartmentMismatch && isBarTargetDept && cat.departmentType === 'kitchen' && cat.productType === 'prepared_food') {
      throw new DomainError(
        `"${cat.name}" is a Kitchen food item and cannot be assigned to Bar department "${dept.name}". Select a Kitchen or Restaurant department instead.`,
        400,
        'DEPARTMENT_CATALOGUE_MISMATCH'
      );
    }

    // Validate optional tenant supplier ownership when provided
    let validatedSupplierId: string | null = null;
    if (sel.supplierId && String(sel.supplierId).trim()) {
      const sup = (await db
        .prepare(`SELECT id FROM suppliers WHERE id = ? AND business_id = ? LIMIT 1`)
        .get(String(sel.supplierId).trim(), params.businessId)) as { id: string } | undefined;
      if (!sup) {
        throw new DomainError('Selected supplier does not belong to this business.', 403, 'FORBIDDEN_SUPPLIER');
      }
      validatedSupplierId = sup.id;
    }

    // Ensure product_categories entry exists cleanly under business
    let catRec = (await db
      .prepare(`SELECT id FROM product_categories WHERE business_id = ? AND department_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`)
      .get(params.businessId, dept.id, cat.subCategory)) as { id: string } | undefined;
    if (!catRec) {
      const catRecId = newId('pcat');
      await db
        .prepare(`INSERT INTO product_categories (id, business_id, department_id, name) VALUES (?, ?, ?, ?)`)
        .run(catRecId, params.businessId, dept.id, cat.subCategory);
      catRec = { id: catRecId };
    }

    const displayName = (sel.customName || cat.name).trim();
    const sizeText = (sel.sizeLabel || cat.sizeLabel || '').trim();
    const prepLabel = sel.preparationMethod ? ` (${sel.preparationMethod})` : '';
    let finalName = displayName;
    if (cat.productType === 'beverage' && sizeText && !displayName.toLowerCase().includes(sizeText.toLowerCase())) {
      finalName = `${displayName} (${sizeText})`;
    } else if (prepLabel && !displayName.includes(sel.preparationMethod || '')) {
      finalName = `${displayName}${prepLabel}`;
    }

    const matchedSize = cat.availableSizes.find((s) => s.label === sizeText);
    const productId = newId('prd');
    const sku = `MNU-${Math.floor(100000 + Math.random() * 900000)}`;
    const qty = Number(sel.openingQty ?? (cat.productType === 'beverage' ? 0 : 100));
    const price = Number(sel.sellingPrice || matchedSize?.suggestedPrice || cat.suggestedPrice || 0);
    const purchasePrice =
      sel.purchasePrice !== undefined && Number(sel.purchasePrice) >= 0
        ? Number(sel.purchasePrice)
        : Math.round(price * 0.45);
    const volumeMl = Number(sel.bottleVolumeMl ?? matchedSize?.volumeMl ?? cat.bottleVolumeMl ?? 0);
    const servingMl = Number(sel.servingSizeMl ?? matchedSize?.servingSizeMl ?? cat.servingSizeMl ?? 0);
    const isFractional =
      sel.isFractional !== undefined
        ? Boolean(sel.isFractional)
        : Boolean(matchedSize?.isFractional ?? (cat.isFractional && servingMl > 0));
    const isRecipeItem = cat.productType === 'beverage' ? 0 : 1;

    await db
      .prepare(
        `INSERT INTO products
         (id, business_id, branch_id, department_id, category_id, name, sku, barcode, image_url, description, product_type, unit,
          purchase_price, selling_price, opening_qty, current_qty, min_stock_level, supplier_id, expiry_date, location_label,
          is_recipe_item, is_fractional, bottle_volume_ml, serving_size_ml, open_bottle_remaining_ml, is_popular, is_available, is_active,
          global_catalogue_id, is_menu_scheduled, prep_time_minutes, daily_stock_limit, sold_out_manual, is_alcoholic,
          country_of_origin, preparation_method, meat_fish_type, ingredients_tags_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        productId,
        params.businessId,
        dept.branch_id,
        dept.id,
        catRec.id,
        finalName,
        sku,
        String(sel.barcode || cat.barcode || '').trim(),
        sel.imageUrl || cat.imageUrl,
        sel.description || cat.description,
        cat.productType,
        cat.defaultUnit,
        purchasePrice,
        price,
        qty,
        qty,
        Number(sel.minStockLevel ?? 5),
        validatedSupplierId,
        String(sel.expiryDate || ''),
        String(sel.storageLocation || ''),
        isRecipeItem,
        isFractional ? 1 : 0,
        volumeMl,
        servingMl,
        0,
        sel.isPopular ? 1 : 0,
        cat.id,
        sel.isMenuScheduled ? 1 : 0,
        Number(sel.prepTimeMinutes || (cat.productType === 'beverage' ? 5 : 20)),
        Number(sel.dailyStockLimit || 0),
        cat.isAlcoholic ? 1 : 0,
        cat.countryOfOrigin,
        sel.preparationMethod || (sizeText || ''),
        cat.brand || cat.meatFishType,
        JSON.stringify(cat.ingredients),
        now,
        now
      );

    if (qty > 0 && params.actorUserId) {
      await db
        .prepare(
          `INSERT INTO stock_movements
           (id, business_id, branch_id, department_id, product_id, movement_type, quantity_delta, previous_qty, new_qty, unit_cost, reason, approved_by_user_id, performed_by_user_id)
           VALUES (?, ?, ?, ?, ?, 'received', ?, 0, ?, ?, 'Catalogue item initial stock', ?, ?)`
        )
        .run(
          newId('stk'),
          params.businessId,
          dept.branch_id,
          dept.id,
          productId,
          qty,
          qty,
          purchasePrice,
          params.actorUserId,
          params.actorUserId
        );
    }

    createdIds.push(productId);
  }

  return { addedCount: createdIds.length, productIds: createdIds };
}

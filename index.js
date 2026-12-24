/**
 * @format
 */

import 'react-native-url-polyfill/auto';
import { AppRegistry, Image, Platform } from 'react-native';
import App from './App';
import { name as appName } from './app.json';

// An in-app update runs from a file, where React Native would look for images
// beside it; they are still the ones inside the APK.
if (Platform.OS === 'android' && !__DEV__) {
  Image.resolveAssetSource.setCustomSourceTransformer(resolver => resolver.resourceIdentifierWithoutScale());
}

AppRegistry.registerComponent(appName, () => App);
// Runs for as long as music plays (started from PlayerContext): keeps JS timers
// alive in the background so the next song can start with the app closed.
AppRegistry.registerHeadlessTask('GroovixKeepAlive', () => () => new Promise(() => {}));

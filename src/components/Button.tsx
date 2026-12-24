import React from 'react';
import { ActivityIndicator, StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import TouchableScale from './TouchableScale';
import { useTheme } from '../context/ThemeContext';
import { ACCENT_FILL, DANGER, DANGER_FILL, GX_DARK, GX_LIGHT, GX_TYPE, ON_ACCENT } from '../theme/groovix';

type Props = {
    label: string;
    onPress?: () => void;
    /** primary: the one main action. secondary: everything beside it. danger: deletes or resets. plain: text only. */
    variant?: 'primary' | 'secondary' | 'danger' | 'plain';
    size?: 'large' | 'medium';
    icon?: string;
    loading?: boolean;
    disabled?: boolean;
    style?: StyleProp<ViewStyle>;
    accessibilityLabel?: string;
};

/** Every labelled call to action in the app, so they all look and press alike. */
export default function Button({ label, onPress, variant = 'primary', size = 'large', icon, loading = false, disabled = false, style, accessibilityLabel }: Props) {
    const { theme } = useTheme();
    const c = theme === 'soundwave' ? GX_LIGHT : GX_DARK;
    const text = variant === 'primary' ? ON_ACCENT : variant === 'danger' ? DANGER : c.onBackground;
    const fill = variant === 'primary' ? ACCENT_FILL : variant === 'danger' ? DANGER_FILL : variant === 'secondary' ? c.control : 'transparent';
    return (
        <TouchableScale
            onPress={onPress}
            disabled={disabled || loading}
            activeScale={0.96}
            style={[styles.base, size === 'large' ? styles.large : styles.medium, { backgroundColor: fill }, style]}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel ?? label}
            accessibilityState={{ disabled: disabled || loading, busy: loading }}
        >
            {loading ? <ActivityIndicator size="small" color={text} /> : <>
                {icon ? <Ionicons name={icon} size={size === 'large' ? 20 : 18} color={text} style={disabled && styles.off} /> : null}
                <Text style={[size === 'large' ? GX_TYPE.titleMedium : GX_TYPE.titleSmall, styles.label, { color: text }, disabled && styles.off]} numberOfLines={1}>{label}</Text>
            </>}
        </TouchableScale>
    );
}

const styles = StyleSheet.create({
    base: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderRadius: 999 },
    large: { height: 52, paddingHorizontal: 24 },
    medium: { height: 44, paddingHorizontal: 18 },
    label: { fontFamily: 'SFProDisplay-Semibold', flexShrink: 1, includeFontPadding: false },
    off: { opacity: 0.45 },
});

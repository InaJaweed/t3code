#import <Foundation/Foundation.h>
#include <stdint.h>

// Public Foundation API: 0 nominal, 1 fair, 2 serious, 3 critical; -1 if unknown.
int32_t t3_macos_thermal_state(void) {
    @autoreleasepool {
        NSProcessInfoThermalState state = [[NSProcessInfo processInfo] thermalState];
        switch (state) {
            case NSProcessInfoThermalStateNominal:
                return 0;
            case NSProcessInfoThermalStateFair:
                return 1;
            case NSProcessInfoThermalStateSerious:
                return 2;
            case NSProcessInfoThermalStateCritical:
                return 3;
            default:
                return -1;
        }
    }
}

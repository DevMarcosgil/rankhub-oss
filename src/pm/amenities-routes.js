import {mountWorkspace} from './workspace.js';
import {amenityWorkspace} from './amenities.js';

export function mountAmenities(app){
  mountWorkspace(app,{
    slug:'amenities',title:'Amenity reservations',
    access:({rights})=>rights.editLeases,
    run:amenityWorkspace
  });
}
